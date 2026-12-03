// Journey: who is in a direct-message call is what the database recorded (BUGS.md L21).
//
// A member's client holds a dm_call_participants row while it is in the call (join_dm_call,
// heartbeat_dm_call every 20 s, leave_dm_call), and the database announces each change on
// dm-call:<conversation> as call-membership (20261201100001). Clients read the rows when they
// open the conversation and apply the announcements; a presence entry, whose key the client
// chooses, adds no one. A closing page leaves at once; a killed one is swept 60 s after its last
// heartbeat. The last one out ends the call and finalizes its notice. Clients still track
// presence on dm-call:, which apps before 1.9.9 read.
//
// An app before 1.9.9 records no row. Played here by hand: its answer goes through send_signal as
// its account, and its presence is the scripted server's. A member the database named as an
// answer's sender counts while its presence stays: the call outlives its last member with a row,
// and ends once the older app's presence goes.
//
// The stack runs no Realtime: a scripted server answers joins and heartbeats, delivers every row
// the database writes to realtime.messages to the sockets that joined its topic, and relays a
// client's own broadcast only on topics that take one (user:, typing:). It records the presence a
// client tracks and sends presence state only when the test injects it. /api/livekit/config
// answers that LiveKit is off: calls run peer to peer.

import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect, type Browser, type Page, type WebSocketRoute } from '@playwright/test'
import { adminClient, createUser, deleteUser, dismissAnnouncements, signIn, userClient, type SpecUser } from './harness'
import { writeSpeechWav } from './livekit'

const speech = writeSpeechWav()
const run = promisify(execFile)

test.describe.configure({ mode: 'serial' })
test.use({
  serviceWorkers: 'block',
  permissions: ['microphone'],
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${speech}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
})

const admin = adminClient()
// No account of the instance.
const STRANGER = '00000000-0000-4000-8000-00000000d0c5'
let alice: SpecUser
let bob: SpecUser
let carol: SpecUser
let older: SpecUser
let group = ''
let mixed = ''

const dbContainer = (() => {
  let cid = ''
  return () => {
    if (cid) return cid
    const project = process.env.E2E_PROJECT || 'hme2e'
    cid = execFileSync('docker', ['ps', '-q',
      '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=db']).toString().trim()
    if (!cid) throw new Error(`no db container for project ${project}`)
    return cid
  }
})()

async function sql(query: string): Promise<string> {
  const { stdout } = await run('docker', ['exec', '-i', dbContainer(), 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1',
    '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', query], { maxBuffer: 64 * 1024 * 1024 })
  return stdout.trim()
}

/** Phoenix frames: vsn 1.0.0 objects, vsn 2.0.0 arrays [join_ref, ref, topic, event, payload]. */
interface Frame {
  topic: string
  event: string
  payload: any
  ref: string | null
  join_ref: string | null
}

interface Socket {
  page: Page
  ws: WebSocketRoute
  array: boolean
  open: boolean
  joined: Map<string, string>
}

class ScriptedRealtime {
  private sockets: Socket[] = []
  private delivered = new Set<string>()
  private since = ''
  private timer: ReturnType<typeof setInterval> | null = null
  private polling = false
  /** Presence each page tracked, by topic (without the realtime: prefix). */
  readonly tracked: Array<{ page: Page; topic: string; meta: any }> = []

  async start(): Promise<void> {
    this.since = await sql('SELECT now()::timestamp::text')
    this.timer = setInterval(() => void this.poll(), 150)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Open sockets that joined `topic` (without the realtime: prefix). */
  joinedBy(topic: string, page?: Page): number {
    return this.sockets.filter((s) => s.open && s.joined.has(`realtime:${topic}`) && (!page || s.page === page)).length
  }

  async attach(page: Page): Promise<void> {
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => this.accept(page, ws))
  }

  /** Presence state on `topic` as Realtime sends it, to `page`'s sockets that joined it. */
  presenceState(page: Page, topic: string, state: Record<string, Record<string, unknown>>): number {
    let sent = 0
    for (const socket of this.sockets) {
      const joinRef = socket.joined.get(`realtime:${topic}`)
      if (socket.page !== page || !socket.open || !joinRef) continue
      const payload = Object.fromEntries(Object.entries(state).map(([key, meta]) =>
        [key, { metas: [{ phx_ref: `injected-${key}`, ...meta }] }]))
      this.send(socket, { topic: `realtime:${topic}`, event: 'presence_state', payload, ref: null, join_ref: joinRef })
      sent++
    }
    return sent
  }

  private accept(page: Page, ws: WebSocketRoute): void {
    const socket: Socket = { page, ws, array: false, open: true, joined: new Map() }
    this.sockets.push(socket)
    ws.onClose(() => { socket.open = false })
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const parsed = JSON.parse(raw)
      socket.array = Array.isArray(parsed)
      const frame: Frame = socket.array
        ? { join_ref: parsed[0], ref: parsed[1], topic: parsed[2], event: parsed[3], payload: parsed[4] }
        : parsed
      const reply = () => this.send(socket, { topic: frame.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: frame.ref, join_ref: frame.join_ref })
      if (frame.event === 'phx_join') {
        socket.joined.set(frame.topic, String(frame.ref))
        reply()
      } else if (frame.event === 'phx_leave') {
        socket.joined.delete(frame.topic)
        reply()
      } else if (frame.event === 'presence') {
        if (frame.payload?.event === 'track') {
          this.tracked.push({ page, topic: frame.topic.replace(/^realtime:/, ''), meta: frame.payload.payload })
        }
        if (frame.ref) reply()
      } else if (frame.event === 'broadcast') {
        if (/^realtime:(user|typing):/.test(frame.topic)) {
          for (const other of this.sockets) {
            const joinRef = other.joined.get(frame.topic)
            if (other === socket || !other.open || !joinRef) continue
            this.send(other, { topic: frame.topic, event: 'broadcast', payload: frame.payload, ref: null, join_ref: joinRef })
          }
        }
        if (frame.ref) reply()
      } else if (frame.ref) {
        reply()
      }
    })
  }

  private send(socket: Socket, frame: Frame): void {
    if (!socket.open) return
    socket.ws.send(JSON.stringify(socket.array ? [frame.join_ref, frame.ref, frame.topic, frame.event, frame.payload] : frame))
  }

  /** Delivers the rows the database wrote since start() to the sockets that joined their topic. */
  private async poll(): Promise<void> {
    if (this.polling || !this.since) return
    this.polling = true
    try {
      const out = await sql(`SELECT json_build_object('id', id, 'topic', topic, 'event', event, 'payload', payload)::text
                               FROM realtime.messages WHERE inserted_at >= '${this.since}' ORDER BY inserted_at, id`)
      for (const line of out.split('\n').filter(Boolean)) {
        const row = JSON.parse(line) as { id: string; topic: string; event: string; payload: unknown }
        if (this.delivered.has(row.id)) continue
        this.delivered.add(row.id)
        const topic = `realtime:${row.topic}`
        for (const socket of this.sockets) {
          const joinRef = socket.joined.get(topic)
          if (!socket.open || !joinRef) continue
          this.send(socket, { topic, event: 'broadcast', payload: { type: 'broadcast', event: row.event, payload: row.payload }, ref: null, join_ref: joinRef })
        }
      }
    } catch {
      // A failed read is retried on the next tick.
    } finally {
      this.polling = false
    }
  }
}

/** Every RTCPeerConnection the page makes. */
const recordPeerConnections = () => {
  const Native = window.RTCPeerConnection
  const made: RTCPeerConnection[] = []
  ;(window as any).__peerConnections = made
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super(config)
      made.push(this)
    }
  } as typeof RTCPeerConnection
}

const connections = (page: Page) => page.evaluate(() => ((window as any).__peerConnections as RTCPeerConnection[]).map((pc) => pc.connectionState))

/** `clock`: the page's timers are Playwright's, running at real speed until the test moves them. */
async function openAs(browser: Browser, realtime: ScriptedRealtime, user: SpecUser, { clock = false } = {}): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  if (clock) await page.clock.install()
  await page.addInitScript(recordPeerConnections)
  await realtime.attach(page)
  await page.route('**/api/livekit/config*', (route) =>
    route.fulfill({ json: { enabled: false, mode: 'hybrid', wsUrl: null, allowFederatedVoice: true } }))
  await signIn(page, user)
  return page
}

const banner = (page: Page) => page.locator('.dm-call-banner')
/** Profile ids of the call's rows, sorted. */
const members = (conversation = group) => sql(`SELECT coalesce(string_agg(profile_id::text, ',' ORDER BY profile_id::text), '')
                                                 FROM public.dm_call_participants WHERE conversation_id = '${conversation}'`)
/** The type of the conversation's latest call notice. */
const notice = (conversation: string) => sql(`SELECT metadata->>'type' FROM public.messages
                                               WHERE conversation_id = '${conversation}' AND is_system
                                                 AND metadata->>'type' IN ('call_started', 'call_ended')
                                               ORDER BY created_at DESC LIMIT 1`)
const sorted = (...users: SpecUser[]) => users.map((u) => u.id).sort().join(',')
/** call-membership announcements of `user` since `since`, as type/reason. */
const announced = (user: SpecUser, since: string) => sql(`SELECT coalesce(string_agg(payload->>'type' || coalesce('/' || (payload->>'reason'), ''), ',' ORDER BY inserted_at), '')
                                                           FROM realtime.messages
                                                          WHERE topic = 'dm-call:${group}' AND event = 'call-membership'
                                                            AND payload->>'profileId' = '${user.id}' AND inserted_at >= '${since}'`)
const lastSeen = (user: SpecUser) => sql(`SELECT last_seen_at::text FROM public.dm_call_participants
                                           WHERE conversation_id = '${group}' AND profile_id = '${user.id}'`)

async function inCall(page: Page): Promise<void> {
  await expect.poll(() => connections(page), { timeout: 30_000 }).toContain('connected')
}

/** Hangs up from the call view, or from the dock when the view is closed. */
async function leaveVoice(page: Page): Promise<void> {
  if (await page.getByTestId('voice-leave').isVisible()) {
    await page.getByTestId('voice-leave').click()
  } else {
    if (await page.getByTestId('mini-expand').isVisible()) await page.getByTestId('mini-expand').click()
    await page.getByTestId('dock-leave').click()
  }
  await expect(page.getByTestId('voice-leave')).toHaveCount(0, { timeout: 15_000 })
  await expect(page.getByTestId('dock-leave')).toHaveCount(0, { timeout: 15_000 })
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  alice = await createUser(admin, 'dcma')
  bob = await createUser(admin, 'dcmb')
  carol = await createUser(admin, 'dcmc')
  older = await createUser(admin, 'dcmo')
  const dm = await admin.from('conversations').insert({ type: 'group', name: 'Call group', created_by: alice.id }).select('id').single()
  if (dm.error || !dm.data) throw new Error(`conversation: ${dm.error?.message}`)
  group = dm.data.id
  const parts = await admin.from('conversation_participants').insert([alice, bob, carol].map((u) => ({ conversation_id: group, user_id: u.id })))
  if (parts.error) throw new Error(`participants: ${parts.error.message}`)
  const other = await admin.from('conversations').insert({ type: 'group', name: 'Mixed call', created_by: alice.id }).select('id').single()
  if (other.error || !other.data) throw new Error(`conversation: ${other.error?.message}`)
  mixed = other.data.id
  const mixedParts = await admin.from('conversation_participants').insert([alice, carol, older].map((u) => ({ conversation_id: mixed, user_id: u.id })))
  if (mixedParts.error) throw new Error(`participants: ${mixedParts.error.message}`)
})

test.afterAll(async () => {
  if (group) await admin.from('conversations').delete().eq('id', group)
  if (mixed) await admin.from('conversations').delete().eq('id', mixed)
  await deleteUser(admin, older)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
  await deleteUser(admin, carol)
})

test('a DM call lists the members the database recorded: a presence claim adds no one, a killed member is swept, a closed tab leaves at once, the last one out ends the call', async ({ browser }) => {
  test.setTimeout(300_000)
  const realtime = new ScriptedRealtime()
  await realtime.start()
  try {
    let b = await openAs(browser, realtime, bob)
    await b.goto('/dm')
    await expect.poll(() => realtime.joinedBy(`dm-calls:${bob.id}`), { timeout: 30_000 }).toBe(1)
    const a = await openAs(browser, realtime, alice, { clock: true })
    await a.goto(`/dm/${group}`)
    await dismissAnnouncements(a)
    let c: Page

    await test.step('Alice calls the group and Bob answers: each holds a row the database announced, and still tracks presence', async () => {
      const since = await sql('SELECT now()::timestamp::text')
      await a.locator('[data-testid="dm-call"]').click()
      await expect(b.getByTestId('incoming-call-modal')).toBeVisible({ timeout: 20_000 })
      await b.getByTestId('incoming-call-accept').click()
      await inCall(a)
      await inCall(b)
      await expect.poll(members, { timeout: 15_000 }).toBe(sorted(alice, bob))
      expect(await announced(alice, since)).toBe('joined')
      expect(await announced(bob, since)).toBe('joined')
      expect(await sql(`SELECT is_caller::text || ',' || (system_message_id IS NOT NULL)::text FROM public.dm_call_participants
                         WHERE conversation_id = '${group}' AND profile_id = '${alice.id}'`)).toBe('true,true')
      // Apps before 1.9.9 read membership from presence.
      for (const [page, isCaller] of [[a, true], [b, false]] as const) {
        expect(realtime.tracked.filter((t) => t.page === page && t.topic === `dm-call:${group}`)
          .some((t) => t.meta?.isCaller === isCaller && t.meta?.callType === 'voice')).toBe(true)
      }
    })

    await test.step('Carol opens the conversation: its call shows the two members the database lists', async () => {
      c = await openAs(browser, realtime, carol)
      await c.goto(`/dm/${group}`)
      await dismissAnnouncements(c)
      await expect(banner(c)).toContainText('2 in call', { timeout: 30_000 })
      await expect(banner(c).locator('.call-banner-avatar')).toHaveCount(2)
    })

    await test.step('presence naming Carol and an account outside the call, as a member could track it, adds no one', async () => {
      await expect.poll(() => realtime.joinedBy(`dm-call:${group}`, c), { timeout: 15_000 }).toBe(1)
      const meta = { callType: 'voice', joinedAt: new Date().toISOString(), isCaller: false, systemMessageId: null }
      expect(realtime.presenceState(c, `dm-call:${group}`, { [alice.id]: meta, [bob.id]: meta, [carol.id]: meta, [STRANGER]: meta })).toBe(1)
      await c.waitForTimeout(2_000)
      await expect(banner(c)).toContainText('2 in call')
      await expect(banner(c).locator('.call-banner-avatar')).toHaveCount(2)
    })

    await test.step('a heartbeat every 20 s keeps the caller\'s row', async () => {
      const before = await lastSeen(alice)
      await a.clock.runFor(21_000)
      await expect.poll(() => lastSeen(alice), { timeout: 10_000 }).not.toBe(before)
      expect(await members()).toBe(sorted(alice, bob))
    })

    await test.step('Bob\'s page is killed: his row stays until the sweep finds it unseen for 60 s, then Carol sees one member', async () => {
      const since = await sql('SELECT now()::timestamp::text')
      const cdp = await b.context().newCDPSession(b)
      void cdp.send('Page.crash').catch(() => {})
      await c.waitForTimeout(3_000)
      expect(await members()).toBe(sorted(alice, bob))
      await expect(banner(c)).toContainText('2 in call')

      // Unseen for 60 s, as the 20-second pg_cron sweep finds it.
      await sql(`UPDATE public.dm_call_participants SET last_seen_at = now() - interval '61 seconds'
                  WHERE conversation_id = '${group}' AND profile_id = '${bob.id}'`)
      await sql('SELECT public.sweep_stale_dm_call_participants()')
      expect(await members()).toBe(alice.id)
      expect(await announced(bob, since)).toBe('left/timeout')
      await expect(banner(c)).toContainText('1 in call', { timeout: 15_000 })
      await b.context().close()
    })

    await test.step('Bob comes back and joins from the banner: Carol sees two members again', async () => {
      b = await openAs(browser, realtime, bob)
      await b.goto(`/dm/${group}`)
      await dismissAnnouncements(b)
      await expect(banner(b)).toContainText('1 in call', { timeout: 30_000 })
      await b.locator('.call-banner-join').click()
      await inCall(b)
      await expect.poll(members, { timeout: 15_000 }).toBe(sorted(alice, bob))
      await expect(banner(c)).toContainText('2 in call', { timeout: 15_000 })
    })

    await test.step('Bob closes his tab: his page leaves on its way out, with no sweep', async () => {
      const since = await sql('SELECT now()::timestamp::text')
      // A page.route holds every request of the page; one held while the page unloads is
      // cancelled (10 of 30 keepalive POSTs lost, Chromium 2026-12-02). Browsers have no routes.
      await b.unrouteAll({ behavior: 'wait' })
      await b.goto('about:blank')
      await expect.poll(members, { timeout: 5_000 }).toBe(alice.id)
      expect(await announced(bob, since)).toBe('left/left')
      await expect(banner(c)).toContainText('1 in call', { timeout: 15_000 })
      await b.context().close()
    })

    await test.step('Alice, the last one in, hangs up: her row goes, the call ends for Carol and its notice is finalized', async () => {
      const since = await sql('SELECT now()::timestamp::text')
      await leaveVoice(a)
      await expect.poll(members, { timeout: 10_000 }).toBe('')
      expect(await announced(alice, since)).toBe('left/left')
      await expect(banner(c)).toHaveCount(0, { timeout: 15_000 })
      await expect.poll(() => notice(group), { timeout: 15_000 }).toBe('call_ended')
    })

    await a.context().close()
    await c.context().close()
  } finally {
    realtime.stop()
  }
})

test('an app before 1.9.9 that answers stays in the call while its presence does: the last member with a row leaving does not end it', async ({ browser }) => {
  test.setTimeout(180_000)
  const realtime = new ScriptedRealtime()
  await realtime.start()
  const topic = `dm-call:${mixed}`
  const meta = { callType: 'voice', joinedAt: new Date().toISOString(), isCaller: false, systemMessageId: null }
  try {
    const c = await openAs(browser, realtime, carol)
    await c.goto(`/dm/${mixed}`)
    await dismissAnnouncements(c)
    await expect.poll(() => realtime.joinedBy(topic, c), { timeout: 30_000 }).toBe(1)
    const a = await openAs(browser, realtime, alice)
    await a.goto(`/dm/${mixed}`)
    await dismissAnnouncements(a)

    await test.step('Alice calls the group; Carol, rung, sees her as the one member', async () => {
      await a.locator('[data-testid="dm-call"]').click()
      await expect.poll(() => members(mixed), { timeout: 30_000 }).toBe(alice.id)
      await expect(c.getByTestId('incoming-call-modal')).toBeVisible({ timeout: 20_000 })
      await expect(banner(c)).toContainText('1 in call', { timeout: 15_000 })
    })

    await test.step('the older app answers as 1.9.8 does, through send_signal, and tracks presence: both list it; a stranger in presence is not listed', async () => {
      const app = await userClient(older)
      const { error } = await app.rpc('send_signal', { p_topic: topic, p_event: 'call-signal', p_payload: { type: 'accept', callType: 'voice' } })
      if (error) throw new Error(`send_signal: ${error.message}`)
      await expect.poll(() => realtime.joinedBy(topic, a), { timeout: 15_000 }).toBe(1)
      for (const page of [a, c]) {
        expect(realtime.presenceState(page, topic, { [alice.id]: meta, [older.id]: meta, [STRANGER]: meta })).toBe(1)
      }
      await expect(banner(c)).toContainText('2 in call', { timeout: 15_000 })
      expect(await members(mixed)).toBe(alice.id)
    })

    await test.step('Alice hangs up: the call goes on for the older app, its notice still open', async () => {
      await leaveVoice(a)
      await expect.poll(() => members(mixed), { timeout: 10_000 }).toBe('')
      for (const page of [a, c]) expect(realtime.presenceState(page, topic, { [older.id]: meta })).toBe(1)
      await expect(banner(c)).toContainText('1 in call', { timeout: 15_000 })
      await c.waitForTimeout(6_000)
      await expect(banner(c)).toContainText('1 in call')
      await expect(banner(c).locator('.call-banner-join')).toBeVisible()
      expect(await notice(mixed)).toBe('call_started')
    })

    await test.step('the older app closes: its presence goes, the call ends and its notice is finalized', async () => {
      for (const page of [a, c]) expect(realtime.presenceState(page, topic, {})).toBe(1)
      await expect(banner(c)).toHaveCount(0, { timeout: 15_000 })
      await expect.poll(() => notice(mixed), { timeout: 15_000 }).toBe('call_ended')
    })

    await a.context().close()
    await c.context().close()
  } finally {
    realtime.stop()
  }
})

// Journey: a voice channel's game is one game for its call and its chat (20261201300001). A member
// starts it from the voice channel's chat without joining the call; another joins from the notice,
// outside the call too, and both play. A player who leaves the call stays in the game, past the
// relay's 30 s readmit, and the frame moves between the call stage and the chat without reloading.
// In a voice channel where members cannot send, the call admits them, and leaving it ends their game
// at the next readmit with the reason.
// The people in the call see a start at once, as a tile, and the start sound is asked for.
//
// No LiveKit runs in this stack: the voice store is set as a connected call leaves it, with the
// voice_channel_participants row the call would write. No Realtime either: the announcement test
// scripts the socket (page.routeWebSocket) and forwards the rows the database wrote to
// realtime.messages for the server's voice topic, as Realtime delivers them.

import { execFileSync } from 'node:child_process'
import { test, expect, type Browser, type BrowserContext, type FrameLocator, type Page, type WebSocketRoute } from '@playwright/test'
import { addMember, adminClient, createUser, deleteUser, openChannel, seedServer, signIn, type SeededServer, type SpecUser } from './harness'
import { startBackend, type Backend } from './backend'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let alice: SpecUser
let bob: SpecUser
let carol: SpecUser
let backend: Backend
let server: SeededServer
let voiceId = ''

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

function sql(query: string): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return execFileSync('docker', ['exec', '-i', cid, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

async function open(browser: Browser, user: SpecUser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  await backend.route(page)
  await signIn(page, user)
  return { context, page }
}

const game = (page: Page): FrameLocator => page.frameLocator('[data-testid="play-together-frame"]')

async function openActivities(page: Page): Promise<void> {
  await page.getByTestId('composer-attach').click()
  await page.getByTestId('upload-menu-activities').click()
}

/** The voice store as a call to a voice channel leaves it, and the participant row the call writes. */
async function enterCall(page: Page, user: SpecUser, overlay: boolean, channel = voiceId): Promise<void> {
  await must('in the call', admin.from('voice_channel_participants').upsert(
    { channel_id: channel, user_id: user.id, server_id: server.id }, { onConflict: 'channel_id,user_id' }))
  await page.evaluate(({ serverId, channelId, userId, overlay }) => {
    type Store = { $patch: (fn: (state: Record<string, any>) => void) => void }
    const root = document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, Store> } } } }
    }
    const stores = root.__vue_app__.config.globalProperties.$pinia._s
    stores.get('unifiedVoiceChannel')!.$patch((state) => {
      state.isConnected = true
      state.currentServerId = serverId
      state.currentChannelId = channelId
      state.currentChannelName = 'hangout'
      state.localState.userId = userId
      if (overlay) state.isOverlayVisible = true
    })
    stores.get('serverUsers')?.$patch((state) => {
      state.usersInVoiceChannels = { ...state.usersInVoiceChannels, [channelId]: [userId] }
    })
  }, { serverId: server.id, channelId: channel, userId: user.id, overlay })
}

/** Leaves the call as the voice store's leave does, and the participant row goes. */
async function leaveCall(page: Page, user: SpecUser, channel = voiceId): Promise<void> {
  await page.evaluate(() => {
    type Store = { $patch: (fn: (state: Record<string, any>) => void) => void }
    const root = document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, Store> } } } }
    }
    root.__vue_app__.config.globalProperties.$pinia._s.get('unifiedVoiceChannel')!.$patch((state) => {
      state.isConnected = false
      state.currentChannelId = null
      state.currentServerId = null
      state.isOverlayVisible = false
    })
  })
  await must('out of the call', admin.from('voice_channel_participants').delete().eq('channel_id', channel).eq('user_id', user.id))
}

async function endRunning(): Promise<void> {
  await admin.from('activity_sessions').update({ status: 'ended', ended_at: new Date().toISOString(), end_reason: 'journey' })
    .eq('channel_id', voiceId).eq('status', 'active')
}

/** Phoenix frames: vsn 1.0.0 objects, vsn 2.0.0 arrays [join_ref, ref, topic, event, payload]. */
interface Frame {
  topic: string
  event: string
  payload: any
  ref: string | null
  join_ref: string | null
}

/** Answers joins and heartbeats, and forwards the voice topic's rows the database wrote. */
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

  private gameRows(topic: string): string[] {
    return sql(`SELECT id::text || ' ' || event || ' ' || payload::text FROM realtime.messages
                 WHERE topic = '${topic}' AND payload->>'event' = 'game' ORDER BY inserted_at`).split('\n').filter(Boolean)
  }

  /** The rows of `topic` written so far are never delivered: they predate this page. */
  skipWritten(topic: string): void {
    for (const line of this.gameRows(topic)) this.forwarded.add(line.split(' ')[0])
  }

  /** Delivers the game rows of `topic` written since the last call; how many. */
  relayGames(topic: string): number {
    let sent = 0
    for (const line of this.gameRows(topic)) {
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
  backend = await startBackend()
  alice = await createUser(admin, 'vcpa')
  bob = await createUser(admin, 'vcpb')
  carol = await createUser(admin, 'vcpc')
  await must('app on', admin.from('activity_apps').update({ enabled: true }).eq('id', 'drawinphone'))
  server = await seedServer(admin, alice, `Hangout ${alice.username}`)
  await addMember(admin, bob, server.id)
  await addMember(admin, carol, server.id)
  const voice = await must('voice channel', admin.from('channels').insert({ server_id: server.id, name: 'hangout', type: 1 }).select('id').single())
  voiceId = voice.data!.id
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  if (voiceId) {
    await admin.from('voice_channel_participants').delete().eq('channel_id', voiceId)
    await admin.from('activity_sessions').delete().eq('channel_id', voiceId)
  }
  if (server) await admin.from('servers').delete().eq('id', server.id)
  for (const user of [alice, bob, carol]) if (user) await deleteUser(admin, user)
  await backend?.stop()
})

test('a voice channel\'s chat starts its game without the call, and another member joins from the notice', async ({ browser }) => {
  test.setTimeout(150_000)
  const a = await open(browser, alice)
  const b = await open(browser, bob)

  await test.step('+ → Activities in the voice channel\'s chat offers the games, no watching together', async () => {
    await openChannel(a.page, server.id, voiceId)
    await openActivities(a.page)
    const launcher = a.page.getByTestId('activities-launcher')
    await expect(launcher.getByTestId('play-together-app-drawinphone')).toBeVisible()
    await expect(launcher.getByTestId('activities-watch')).toHaveCount(0)
    await launcher.getByTestId('play-together-app-drawinphone').click()
  })

  await test.step('the game docks above the chat; nobody is in the call', async () => {
    const panel = a.page.getByTestId('play-together-panel')
    await expect(panel).toBeVisible()
    await expect(panel).not.toHaveClass(/is-stage/)
    await expect(a.page.getByTestId('voice-overlay')).toHaveCount(0)
    await expect(game(a.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })
    const row = await must('session', admin.from('activity_sessions').select('context').eq('channel_id', voiceId).eq('status', 'active').single())
    expect(row.data!.context).toBe('voice')
    const inCall = await must('call', admin.from('voice_channel_participants').select('user_id').eq('channel_id', voiceId))
    expect(inCall.data).toEqual([])
  })

  await test.step('bob joins from the notice in the voice channel\'s chat, outside the call', async () => {
    await openChannel(b.page, server.id, voiceId)
    await expect(b.page.locator('[data-system-type="activity_started"]')).toHaveCount(1, { timeout: 15_000 })
    await expect(b.page.getByTestId('activity-system-refusal')).toHaveCount(0)
    await expect(b.page.getByTestId('play-together-banner')).toBeVisible({ timeout: 30_000 })
    await b.page.getByTestId('activity-system-join').click()
    await expect(game(b.page).getByTestId('dp-player')).toHaveCount(2, { timeout: 30_000 })
    await expect(game(a.page).getByTestId('dp-player')).toHaveCount(2)
    await expect(b.page.getByTestId('play-together-banner')).toHaveCount(0)
  })

  await test.step('both play: the round starts and each writes a prompt', async () => {
    await game(a.page).getByTestId('dp-start').click()
    for (const [page, text] of [[a.page, 'a kettle singing opera'], [b.page, 'a cactus at the beach']] as const) {
      await game(page).getByTestId('dp-prompt-input').fill(text)
      await game(page).getByTestId('dp-submit').click()
    }
    for (const page of [a.page, b.page]) await expect(game(page).getByTestId('dp-canvas')).toBeVisible({ timeout: 20_000 })
  })

  await a.page.getByTestId('play-together-end').click()
  await expect(game(b.page).getByTestId('dp-ended')).toBeVisible({ timeout: 15_000 })
  await a.context.close()
  await b.context.close()
})

test('a player who leaves the call stays in the game, and the frame moves between stage and chat without reloading', async ({ browser }) => {
  test.setTimeout(180_000)
  const a = await open(browser, alice)
  const b = await open(browser, bob)

  await openChannel(a.page, server.id, voiceId)
  await openActivities(a.page)
  await a.page.getByTestId('play-together-app-drawinphone').click()
  await expect(game(a.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })

  /** The frame's document carries a mark a reload would lose. */
  const frame = () => {
    const found = b.page.frames().find((f) => f.url().includes('/activities/frame/drawinphone'))
    if (!found) throw new Error('no game frame')
    return found
  }
  const mark = () => frame().evaluate(() => (window as unknown as { __journey?: string }).__journey ?? null)

  await test.step('bob, in the call, joins from its tile; the game takes the stage', async () => {
    await openChannel(b.page, server.id, voiceId)
    await enterCall(b.page, bob, true)
    const tile = b.page.locator('.voice-overlay [data-testid="call-activity-tile"][data-kind="game"]')
    await expect(tile).toBeVisible({ timeout: 30_000 })
    await tile.getByTestId('play-together-join').click()
    await expect(b.page.locator('.voice-overlay [data-testid="play-together-panel"]')).toHaveClass(/is-stage/)
    await expect(game(b.page).getByTestId('dp-player')).toHaveCount(2, { timeout: 30_000 })
    await frame().evaluate(() => { (window as unknown as { __journey?: string }).__journey = 'first load' })
  })

  await test.step('leaving the call docks the game above the voice channel\'s chat, same frame', async () => {
    await leaveCall(b.page, bob)
    await expect(b.page.getByTestId('voice-overlay')).toHaveCount(0)
    const docked = b.page.getByTestId('play-together-panel')
    await expect(docked).toBeVisible()
    await expect(docked).not.toHaveClass(/is-stage/)
    await expect(b.page.getByTestId('play-together-mini')).toHaveCount(0)
    expect(await mark()).toBe('first load')
  })

  await test.step('past the relay\'s 30 s readmit he is still a player', async () => {
    await b.page.waitForTimeout(35_000)
    await expect(game(a.page).getByTestId('dp-player')).toHaveCount(2)
    await expect(game(b.page).getByTestId('dp-player')).toHaveCount(2)
    await expect(b.page.getByTestId('play-together-status')).toHaveCount(0)
    expect(await mark()).toBe('first load')
  })

  await test.step('elsewhere it runs behind the corner card; Return brings back the voice channel\'s chat', async () => {
    await b.page.evaluate((path) => {
      const root = document.querySelector('#app') as unknown as {
        __vue_app__: { config: { globalProperties: { $router: { push: (p: string) => Promise<unknown> } } } }
      }
      return root.__vue_app__.config.globalProperties.$router.push(path)
    }, `/chat/${server.id}/${server.generalChannelId}`)
    await expect(b.page.getByTestId('play-together-mini')).toBeVisible()
    await expect(b.page.getByTestId('play-together-panel')).toHaveCount(0)
    await b.page.getByTestId('play-together-return').click()
    await expect(b.page).toHaveURL(new RegExp(`/chat/${server.id}/${voiceId}`))
    await expect(b.page.getByTestId('play-together-panel')).toBeVisible()
    expect(await mark()).toBe('first load')
  })

  await test.step('entering the call again takes the game to the stage, same frame', async () => {
    await enterCall(b.page, bob, false)
    await expect(b.page.locator('.voice-overlay [data-testid="play-together-panel"]')).toHaveClass(/is-stage/, { timeout: 15_000 })
    await expect(b.page.locator('main [data-testid="play-together-panel"]')).toHaveCount(0)
    expect(await mark()).toBe('first load')
    await leaveCall(b.page, bob)
  })

  await a.page.getByTestId('play-together-end').click()
  await a.context.close()
  await b.context.close()
})

test('in a voice channel he cannot write in, the call lets him play; leaving it ends his game with the reason', async ({ browser }) => {
  test.setTimeout(150_000)
  const booth = await must('booth', admin.from('channels').insert({ server_id: server.id, name: 'booth', type: 1 }).select('id').single())
  const boothId = booth.data!.id
  const everyone = await must('default role', admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single())
  await must('deny send', admin.from('channel_permission_overrides').insert({
    channel_id: boothId, target_type: 'role', role_id: everyone.data!.id, allow_permissions: 0, deny_permissions: 4096,
  }))
  const a = await open(browser, alice)
  const b = await open(browser, bob)
  try {
    await openChannel(a.page, server.id, boothId)
    await openActivities(a.page)
    await a.page.getByTestId('play-together-app-drawinphone').click()
    await expect(game(a.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })

    await test.step('outside the call he is told why, with no Join', async () => {
      await openChannel(b.page, server.id, boothId)
      await expect(b.page.getByTestId('play-together-refusal')).toHaveText('You can’t send messages in this channel.', { timeout: 30_000 })
      await expect(b.page.getByTestId('play-together-join')).toHaveCount(0)
    })

    await test.step('in the call he joins from its tile and plays', async () => {
      await enterCall(b.page, bob, true, boothId)
      const tile = b.page.locator('.voice-overlay [data-testid="call-activity-tile"][data-kind="game"]')
      await expect(tile.getByTestId('play-together-join')).toBeVisible({ timeout: 30_000 })
      await tile.getByTestId('play-together-join').click()
      await expect(game(b.page).getByTestId('dp-player')).toHaveCount(2, { timeout: 30_000 })
      await expect(game(a.page).getByTestId('dp-player')).toHaveCount(2)
    })

    await test.step('out of the call, the relay\'s next readmit refuses him and the client says why', async () => {
      await leaveCall(b.page, bob, boothId)
      await expect(b.page.locator('.Vue-Toastification__toast')).toContainText('You can’t send messages in this channel.', { timeout: 45_000 })
      await expect(b.page.getByTestId('play-together-panel')).toHaveCount(0)
      await expect(b.page.getByTestId('play-together-mini')).toHaveCount(0)
      await expect(b.page.getByTestId('play-together-refusal')).toHaveText('You can’t send messages in this channel.', { timeout: 15_000 })
      await expect(game(a.page).getByTestId('dp-player')).toHaveCount(1, { timeout: 15_000 })
    })

    await a.page.getByTestId('play-together-end').click()
  } finally {
    await admin.from('voice_channel_participants').delete().eq('channel_id', boothId)
    await admin.from('activity_sessions').delete().eq('channel_id', boothId)
    await a.context.close()
    await b.context.close()
  }
})

test('the people in the call see a game start at once and hear it', async ({ browser }) => {
  test.setTimeout(150_000)
  await endRunning()
  const c = await open(browser, carol)
  const realtime = await ScriptedRealtime.attach(c.page)
  const topic = `voice-channels:${server.id}`
  realtime.skipWritten(topic)
  await openChannel(c.page, server.id, server.generalChannelId)
  await expect.poll(() => realtime.joined.has(`realtime:${topic}`), { timeout: 30_000 }).toBe(true)
  await enterCall(c.page, carol, true)
  await expect(c.page.getByTestId('voice-overlay')).toBeVisible({ timeout: 15_000 })
  await expect(c.page.locator('.voice-overlay [data-testid="call-activity-tile"]')).toHaveCount(0)
  // The start sound's request, whatever the notification settings then let through.
  await expect.poll(() => c.page.evaluate(() => {
    const root = document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, { $onAction: (fn: (a: { name: string; args: unknown[] }) => void) => void }> } } } }
    }
    const store = root.__vue_app__.config.globalProperties.$pinia._s.get('notification')
    if (!store) return false
    const w = window as unknown as { __sounds?: unknown[] }
    w.__sounds = []
    store.$onAction(({ name, args }) => { if (name === 'playNotificationSound') w.__sounds!.push(args[0]) })
    return true
  }), { timeout: 15_000 }).toBe(true)

  // Alice starts it from the voice channel's chat, outside the call.
  const a = await open(browser, alice)
  await openChannel(a.page, server.id, voiceId)
  await openActivities(a.page)
  await a.page.getByTestId('play-together-app-drawinphone').click()
  await expect(game(a.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })

  const relayed = Date.now()
  expect(realtime.relayGames(topic)).toBe(1)
  const tile = c.page.locator('.voice-overlay .tile-grid [data-testid="call-activity-tile"][data-kind="game"]')
  // The call view's own read comes every 15 s; the broadcast shows it before.
  await expect(tile).toBeVisible({ timeout: 5_000 })
  expect(Date.now() - relayed).toBeLessThan(5_000)
  await expect(tile.getByTestId('play-together-join')).toBeVisible()
  await expect.poll(() => c.page.evaluate(() => (window as unknown as { __sounds?: unknown[] }).__sounds)).toEqual(['voice_channel_activity'])

  // The end reaches the call as well: the tile goes.
  await a.page.getByTestId('play-together-end').click()
  await expect.poll(() => realtime.relayGames(topic), { timeout: 15_000 }).toBe(1)
  await expect(tile).toHaveCount(0, { timeout: 5_000 })

  await leaveCall(c.page, carol)
  await a.context.close()
  await c.context.close()
})

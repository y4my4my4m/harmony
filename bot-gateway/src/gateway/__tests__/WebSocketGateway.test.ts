import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebSocketServer, WebSocket } from 'ws'
import { createHash } from 'crypto'
import type { AddressInfo } from 'net'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const TOKEN = 'hrm_bot_9f2c1d4e8a7b'
const TOKEN_SHA256 = createHash('sha256').update(TOKEN).digest('hex')

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  config: {
    supabaseUrl: 'http://localhost:54321',
    port: 3002,
    nodeEnv: 'test',
    instanceDomain: 'harmony.test',
    websocket: { heartbeatInterval: 30_000, maxConnectionsPerBot: 5, identifyTimeoutMs: 30_000, revalidateIntervalMs: 30_000 },
    rateLimit: { windowMs: 60_000, maxRequests: 100 },
  },
}))

vi.mock('../../config/supabase.js', () => ({
  supabase: { rpc: mocks.rpc, from: mocks.from },
  config: mocks.config,
}))

import {
  FRAME_LIMIT,
  FRAME_WINDOW_MS,
  FrameRateLimiter,
  NOT_AUTHENTICATED_CLOSE,
  TOO_MANY_CONNECTIONS_CLOSE,
  WebSocketGateway,
  parsePresenceDeltas,
  matrixMembers,
  sessionRevocationReason,
} from '../WebSocketGateway.js'
import { FakeDb } from '../../__tests__/fakeSupabase.js'
import { forgetBridgeConsent } from '../../bridge/memberConsent.js'

const VALID_VERIFICATION = {
  valid: true,
  bot_id: BOT_ID,
  username: 'testbot',
  scopes: ['bot'],
}

const tableCalls: { table: string; method: string; args: any[] }[] = []

/**
 * Heartbeat payloads passed to `.update()` on bot_presence, in call order.
 * Terminated sockets from an earlier test can still emit an offline update here,
 * so status writes are excluded.
 */
function heartbeatUpdates(): any[] {
  return tableCalls
    .filter((c) => c.table === 'bot_presence' && c.method === 'update')
    .map((c) => c.args[0])
    .filter((payload) => payload && 'latency_ms' in payload)
}

/**
 * Every builder method chains and resolves empty. Presence writes end in a bare
 * `.then()` with no callback, so the thenable has to tolerate that.
 */
function stubTables() {
  const settle = (resolve?: (r: unknown) => unknown) => {
    const result = { data: null, error: null }
    return typeof resolve === 'function' ? resolve(result) : Promise.resolve(result)
  }
  mocks.from.mockImplementation((table: string) => {
    const builder: any = new Proxy(
      { then: settle },
      {
        get(target, prop) {
          if (prop in target) return (target as any)[prop]
          return (...args: any[]) => {
            tableCalls.push({ table, method: String(prop), args })
            return builder
          }
        },
      },
    )
    return builder
  })
}

let wss: WebSocketServer
let gateway: WebSocketGateway
let url: string
const sockets: WebSocket[] = []

function connect(): Promise<WebSocket> {
  const ws = new WebSocket(url)
  sockets.push(ws)
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

/** Next frame, or the close code if the socket closes first. */
function nextEvent(ws: WebSocket, timeoutMs = 2000): Promise<{ frame?: any; close?: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no frame and no close within ${timeoutMs}ms`)),
      timeoutMs,
    )
    ws.once('message', (raw) => {
      clearTimeout(timer)
      resolve({ frame: JSON.parse(raw.toString()) })
    })
    ws.once('close', (code) => {
      clearTimeout(timer)
      resolve({ close: code })
    })
  })
}

async function identify(token?: string) {
  const ws = await connect()
  ws.send(JSON.stringify({ op: 2, d: token === undefined ? {} : { token } }))
  return { ws, event: await nextEvent(ws) }
}

beforeEach(async () => {
  mocks.rpc.mockReset()
  forgetBridgeConsent()
  tableCalls.length = 0
  mocks.config.websocket.heartbeatInterval = 30_000
  mocks.config.websocket.maxConnectionsPerBot = 5
  mocks.config.websocket.identifyTimeoutMs = 30_000
  mocks.config.websocket.revalidateIntervalMs = 30_000
  stubTables()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})

  wss = new WebSocketServer({ port: 0, path: '/gateway' })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  gateway = new WebSocketGateway(wss)
  url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/gateway`
})

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  gateway.shutdown()
  await new Promise<void>((resolve) => wss.close(() => resolve()))
  vi.restoreAllMocks()
})

describe('gateway IDENTIFY', () => {
  it('closes 4001 when the payload carries no token', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: null })
    const { event } = await identify()

    expect(event.close).toBe(4001)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('closes 4004 on a token the RPC rejects', async () => {
    mocks.rpc.mockResolvedValue({ data: { valid: false }, error: null })
    const { event } = await identify(TOKEN)

    expect(event.close).toBe(4004)
  })

  it('answers READY with the bot identity, a session id and the heartbeat interval', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { event } = await identify(TOKEN)

    expect(mocks.rpc).toHaveBeenCalledWith('verify_bot_token', { p_token_hash: TOKEN_SHA256 })
    expect(event.frame).toMatchObject({
      op: 0,
      t: 'READY',
      d: {
        bot: { id: BOT_ID, username: 'testbot' },
        heartbeat_interval: 30_000,
      },
    })
    expect(event.frame.d.session_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(event.frame.d.capabilities).toEqual([
      'bridge_sound_sync', 'bridge_emoji_sync', 'bridge_sticker_sync', 'bridge_history_import', 'bridge_privacy',
      'matrix_bridge_v2',
      'matrix_bridge_check',
      'cards',
      'bridge_forums',
      'message_parts',
    ])
    expect(gateway.getConnectedBotCount()).toBe(1)
  })

  it('refuses the connection when the RPC fails', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '42703', message: 'column "is_active" does not exist' },
    })
    const { event } = await identify(TOKEN)

    expect(event.close).toBe(4004)
    expect(gateway.getConnectedBotCount()).toBe(0)
  })

  const refusals: Array<[string, { data: unknown; error: unknown }, string]> = [
    ['a rejected token', { data: { valid: false, error: 'Invalid or expired token' }, error: null }, 'Invalid or expired token'],
    ['an inactive bot', { data: { valid: false, error: 'Bot not found or inactive' }, error: null }, 'Bot not found or inactive'],
    ['a refusal without a reason', { data: { valid: false }, error: null }, 'Invalid or expired token'],
    ['a failed lookup', { data: null, error: { code: '57014', message: 'canceling statement' } }, 'Token verification unavailable'],
  ]
  for (const [what, verification, reason] of refusals) {
    it(`closes 4004 naming the cause for ${what}`, async () => {
      mocks.rpc.mockResolvedValue(verification)
      const ws = await connect()
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        ws.once('close', (code, raw) => resolve({ code, reason: raw.toString() })),
      )
      ws.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))

      expect(await closed).toEqual({ code: 4004, reason })
    })
  }
})

describe('gateway frames', () => {
  it('acknowledges a heartbeat with op 11', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { ws } = await identify(TOKEN)

    ws.send(JSON.stringify({ op: 1 }))
    const event = await nextEvent(ws)

    expect(event.frame).toEqual({ op: 11 })
  })

  it('records the arrival delay past the advertised interval as latency', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    let clock = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    const { ws } = await identify(TOKEN)
    clock += 30_000 + 120
    ws.send(JSON.stringify({ op: 1 }))
    await nextEvent(ws)

    await vi.waitFor(() =>
      expect(heartbeatUpdates()).toContainEqual({
        last_heartbeat_at: new Date(clock).toISOString(),
        latency_ms: 120,
      }),
    )
  })

  it('clamps latency to 0 when a heartbeat arrives early', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    let clock = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    const { ws } = await identify(TOKEN)
    clock += 5_000
    ws.send(JSON.stringify({ op: 1 }))
    await nextEvent(ws)

    await vi.waitFor(() =>
      expect(heartbeatUpdates()).toContainEqual(expect.objectContaining({ latency_ms: 0 })),
    )
  })

  // latency_ms is an integer column (db_schema/init/08_tables_bots_extended.sql).
  it('measures each heartbeat against the previous one, as a whole number', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    let clock = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    const { ws } = await identify(TOKEN)
    clock += 30_000 + 40
    ws.send(JSON.stringify({ op: 1 }))
    await nextEvent(ws)
    clock += 30_000 + 900
    ws.send(JSON.stringify({ op: 1 }))
    await nextEvent(ws)

    await vi.waitFor(() => expect(heartbeatUpdates()).toHaveLength(2))
    expect(heartbeatUpdates().map((u) => u.latency_ms)).toEqual([40, 900])
    for (const update of heartbeatUpdates()) {
      expect(Number.isInteger(update.latency_ms)).toBe(true)
    }
  })

  it('ignores a heartbeat from an unidentified socket', async () => {
    const ws = await connect()
    ws.send(JSON.stringify({ op: 1 }))

    await expect(nextEvent(ws, 300)).rejects.toThrow(/no frame and no close/)
  })

  it('closes 1008 on an unparseable payload', async () => {
    const ws = await connect()
    ws.send('not json')
    const event = await nextEvent(ws)

    expect(event.close).toBe(1008)
  })

  it('drops the bot from the connected set when the socket closes', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { ws } = await identify(TOKEN)
    expect(gateway.getConnectedBotCount()).toBe(1)

    ws.close()
    await vi.waitFor(() => expect(gateway.getConnectedBotCount()).toBe(0))
  })
})

describe('gateway disconnect', () => {
  /** `.eq()` filters of each offline write to bot_presence, in call order. */
  function offlineWrites(): [string, unknown][][] {
    const writes: [string, unknown][][] = []
    let current: [string, unknown][] | null = null
    for (const c of tableCalls) {
      if (c.table !== 'bot_presence') continue
      if (c.method === 'update') {
        current = c.args[0]?.status === 'offline' ? [] : null
        if (current) writes.push(current)
      } else if (c.method === 'eq' && current) {
        current.push([c.args[0], c.args[1]])
      } else {
        current = null
      }
    }
    return writes
  }

  it('leaves the bot online when an earlier socket closes after it reconnected', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const first = await identify(TOKEN)
    const second = await identify(TOKEN)
    expect(gateway.getTotalConnectionCount()).toBe(2)

    first.ws.close()
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(1))
    expect(offlineWrites()).toEqual([])
    expect(gateway.getConnectedBotCount()).toBe(1)

    second.ws.close()
    await vi.waitFor(() => expect(offlineWrites()).toHaveLength(1))
    expect(offlineWrites()[0]).toEqual([
      ['bot_id', BOT_ID],
      ['gateway_session_id', second.event.frame.d.session_id],
    ])
  })

  it('writes offline only for the session the presence row names', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { ws, event } = await identify(TOKEN)

    ws.close()
    await vi.waitFor(() => expect(offlineWrites()).toHaveLength(1))
    expect(offlineWrites()[0]).toContainEqual(['gateway_session_id', event.frame.d.session_id])
  })
})

describe('presence across connections', () => {
  const OTHER_BOT = '00000000-0000-0000-0000-0000000000b9'
  const OTHER_VERIFICATION = { ...VALID_VERIFICATION, bot_id: OTHER_BOT, username: 'otherbot' }
  let db: FakeDb

  beforeEach(() => {
    db = new FakeDb({ bot_presence: [], bots: [{ id: BOT_ID }, { id: OTHER_BOT }] })
    mocks.from.mockImplementation((table: string) => db.from(table))
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
  })

  const row = (botId = BOT_ID) => db.rows('bot_presence').find((r) => r.bot_id === botId)

  async function settled() {
    await vi.waitFor(() => expect((gateway as any).presenceWrites.size).toBe(0))
  }

  /** Closes `ws` from the client and waits for the server's close handler and its writes. */
  async function closeOne(ws: WebSocket) {
    const before = gateway.getTotalConnectionCount()
    ws.close()
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(before - 1))
    await settled()
  }

  /** Holds the first bot_presence upsert until `release()`; `started` resolves as it is issued. */
  function holdFirstUpsert() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    let held = false
    mocks.from.mockImplementation((table: string) => {
      const query: any = db.from(table)
      if (table !== 'bot_presence' || held) return query
      const upsert = query.upsert.bind(query)
      query.upsert = (...args: any[]) => {
        held = true
        upsert(...args)
        const then = query.then.bind(query)
        query.then = (onfulfilled: any, onrejected: any) => {
          markStarted()
          return gate.then(() => then(onfulfilled, onrejected))
        }
        return query
      }
      return query
    })
    return { started, release }
  }

  // Connections open in index order and close in the listed order.
  it.each([
    [0, 1], [1, 0],
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ].map((order) => ({ order: order.join(','), indices: order })))(
    'stays online until the last connection closes, closing in order $order',
    async ({ indices }) => {
      const open: Array<Awaited<ReturnType<typeof identify>>> = []
      for (let i = 0; i < indices.length; i++) open.push(await identify(TOKEN))
      await settled()
      expect(row()).toMatchObject({ status: 'online', gateway_session_id: open.at(-1)!.event.frame.d.session_id })

      for (const [step, index] of indices.entries()) {
        await closeOne(open[index].ws)
        expect(row()?.status).toBe(step === indices.length - 1 ? 'offline' : 'online')
      }
    },
  )

  it('ends at the latest IDENTIFY when an earlier presence write is slower', async () => {
    const { started, release } = holdFirstUpsert()
    const first = await connect()
    const firstReady = nextEvent(first)
    first.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))
    await started

    const second = await connect()
    const secondReady = nextEvent(second)
    second.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(2))
    release()
    const latest = (await secondReady).frame.d.session_id
    await firstReady
    await settled()
    expect(row()).toMatchObject({ status: 'online', gateway_session_id: latest })

    await closeOne(second)
    await closeOne(first)
    expect(row()?.status).toBe('offline')
  })

  it('takes the bot offline when its connection closes during the IDENTIFY presence write', async () => {
    const { started, release } = holdFirstUpsert()
    const ws = await connect()
    ws.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))
    await started

    ws.terminate()
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(0))
    release()
    await settled()
    expect(row()?.status).toBe('offline')
  })

  it('takes a bot offline when its socket identifies as another bot', async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: VALID_VERIFICATION, error: null })
      .mockResolvedValueOnce({ data: OTHER_VERIFICATION, error: null })
    const { ws } = await identify(TOKEN)
    const next = nextEvent(ws)
    ws.send(JSON.stringify({ op: 2, d: { token: 'another-token' } }))
    expect((await next).frame?.d.bot.id).toBe(OTHER_BOT)
    await settled()

    expect(gateway.isBotConnected(BOT_ID)).toBe(false)
    expect(row(BOT_ID)?.status).toBe('offline')
    expect(row(OTHER_BOT)?.status).toBe('online')

    await closeOne(ws)
    expect(row(OTHER_BOT)?.status).toBe('offline')
  })

  it('keeps the row once another process identified the bot', async () => {
    const { ws } = await identify(TOKEN)
    await settled()
    row()!.gateway_session_id = 'other-process'

    await closeOne(ws)
    expect(row()).toMatchObject({ status: 'online', gateway_session_id: 'other-process' })
  })

  it('takes over a row a crashed process left online', async () => {
    db.rows('bot_presence').push({ id: db.nextId(), bot_id: BOT_ID, status: 'online', gateway_session_id: 'crashed' })
    const { ws, event } = await identify(TOKEN)
    await settled()
    expect(db.rows('bot_presence')).toHaveLength(1)
    expect(row()?.gateway_session_id).toBe(event.frame.d.session_id)

    await closeOne(ws)
    expect(row()?.status).toBe('offline')
  })

  it('writes every connected bot offline before shutdown resolves, and nothing after', async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: VALID_VERIFICATION, error: null })
      .mockResolvedValueOnce({ data: VALID_VERIFICATION, error: null })
      .mockResolvedValueOnce({ data: OTHER_VERIFICATION, error: null })
    const open = [await identify(TOKEN), await identify(TOKEN), await identify('another-token')]
    await settled()
    const closed = Promise.all(open.map(({ ws }) => new Promise((resolve) => ws.once('close', resolve))))

    await gateway.shutdown()
    expect(row(BOT_ID)?.status).toBe('offline')
    expect(row(OTHER_BOT)?.status).toBe('offline')

    await closed
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(db.writesTo('bot_presence', 'update')).toHaveLength(2)
  })
})

describe('connections per bot', () => {
  function closeOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise((resolve) => ws.once('close', (code, raw) => resolve({ code, reason: raw.toString() })))
  }

  const presenceUpserts = () => tableCalls.filter((c) => c.table === 'bot_presence' && c.method === 'upsert')

  it('refuses the identify past WS_MAX_CONNECTIONS_PER_BOT and admits one after a close', async () => {
    mocks.config.websocket.maxConnectionsPerBot = 2
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const first = await identify(TOKEN)
    const second = await identify(TOKEN)
    expect(first.event.frame.t).toBe('READY')
    expect(second.event.frame.t).toBe('READY')

    const third = await connect()
    const refused = closeOf(third)
    third.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))

    expect(TOO_MANY_CONNECTIONS_CLOSE).toBe(4029)
    expect(await refused).toEqual({ code: 4029, reason: 'Too many connections' })
    expect(gateway.getTotalConnectionCount()).toBe(2)
    expect(presenceUpserts()).toHaveLength(2)

    first.ws.close()
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(1))
    const fourth = await identify(TOKEN)
    expect(fourth.event.frame.t).toBe('READY')
    expect(gateway.getTotalConnectionCount()).toBe(2)
  })

  it('counts concurrent identifies of one bot', async () => {
    mocks.config.websocket.maxConnectionsPerBot = 1
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const results = await Promise.all([identify(TOKEN), identify(TOKEN), identify(TOKEN)])

    expect(results.filter((r) => r.event.frame?.t === 'READY')).toHaveLength(1)
    expect(results.filter((r) => r.event.close === 4029)).toHaveLength(2)
    expect(gateway.getTotalConnectionCount()).toBe(1)
  })

  it('limits each bot separately', async () => {
    mocks.config.websocket.maxConnectionsPerBot = 1
    const OTHER_BOT = '00000000-0000-0000-0000-0000000000b9'
    mocks.rpc
      .mockResolvedValueOnce({ data: VALID_VERIFICATION, error: null })
      .mockResolvedValueOnce({ data: { ...VALID_VERIFICATION, bot_id: OTHER_BOT, username: 'otherbot' }, error: null })
    const first = await identify(TOKEN)
    const other = await identify('another-token')

    expect(first.event.frame.t).toBe('READY')
    expect(other.event.frame.t).toBe('READY')
    expect(gateway.getConnectedBotCount()).toBe(2)
  })
})

describe('sendToBot', () => {
  it('writes every open connection of the bot and answers how many', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const first = await identify(TOKEN)
    const second = await identify(TOKEN)
    const frames = [nextEvent(first.ws), nextEvent(second.ws)]

    expect(gateway.sendToBot(BOT_ID, { op: 0, t: 'INTERACTION_CREATE', d: { id: 'i1' } })).toBe(2)
    for (const { frame } of await Promise.all(frames)) expect(frame).toEqual({ op: 0, t: 'INTERACTION_CREATE', d: { id: 'i1' } })
    expect(gateway.sendToBot('00000000-0000-0000-0000-0000000000b9', { op: 0, t: 'X', d: {} })).toBe(0)

    first.ws.close()
    second.ws.close()
    await vi.waitFor(() => expect(gateway.getTotalConnectionCount()).toBe(0))
    expect(gateway.sendToBot(BOT_ID, { op: 0, t: 'X', d: {} })).toBe(0)
  })
})

describe('sendToMultipleBots with a time', () => {
  it('writes only the connections opened at or after it, one that identified again included', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const start = Date.now()
    let now = start
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const early = await identify(TOKEN)
    const again = await identify(TOKEN)
    now = start + 5_000
    const late = await identify(TOKEN)
    const got: string[] = []
    for (const [name, ws] of [['early', early.ws], ['again', again.ws], ['late', late.ws]] as const) {
      ws.on('message', (raw) => { const frame = JSON.parse(raw.toString()); if (frame.t === 'X') got.push(`${name} ${frame.d.id}`) })
    }
    const ready = nextEvent(again.ws)
    again.ws.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))
    expect((await ready).frame.t).toBe('READY')

    gateway.sendToMultipleBots([BOT_ID], { op: 0, t: 'X', d: { id: 'late' } }, start + 5_000)
    gateway.sendToMultipleBots([BOT_ID], { op: 0, t: 'X', d: { id: 'all' } })
    await vi.waitFor(() => expect(got).toHaveLength(5))
    expect(got.sort()).toEqual(['again all', 'again late', 'early all', 'late all', 'late late'])
  })
})

describe('identify deadline', () => {
  const DEADLINE_MS = 100

  function closeOf(ws: WebSocket, timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no close within ${timeoutMs}ms`)), timeoutMs)
      ws.once('close', (code, raw) => {
        clearTimeout(timer)
        resolve({ code, reason: raw.toString() })
      })
    })
  }

  beforeEach(() => {
    mocks.config.websocket.identifyTimeoutMs = DEADLINE_MS
  })

  it('closes a socket that never identifies with 4003', async () => {
    const ws = await connect()
    const opened = Date.now()

    expect(NOT_AUTHENTICATED_CLOSE).toBe(4003)
    expect(await closeOf(ws)).toEqual({ code: 4003, reason: 'Not authenticated' })
    expect(Date.now() - opened).toBeGreaterThanOrEqual(DEADLINE_MS - 10)
  })

  it('closes a socket that sends frames but never identifies', async () => {
    const ws = await connect()
    ws.send(JSON.stringify({ op: 1 }))
    ws.send(JSON.stringify({ op: 7, d: { updates: [] } }))

    expect(await closeOf(ws)).toEqual({ code: 4003, reason: 'Not authenticated' })
  })

  it('keeps a socket that identified in time', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { ws, event } = await identify(TOKEN)
    expect(event.frame.t).toBe('READY')

    await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS * 3))
    expect(ws.readyState).toBe(WebSocket.OPEN)
    expect(gateway.isBotConnected(BOT_ID)).toBe(true)
  })

  it('registers nothing for an identify still verifying at the deadline', async () => {
    mocks.rpc.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ data: VALID_VERIFICATION, error: null }), DEADLINE_MS * 3)),
    )
    const ws = await connect()
    const closed = closeOf(ws)
    ws.send(JSON.stringify({ op: 2, d: { token: TOKEN } }))

    expect(await closed).toEqual({ code: 4003, reason: 'Not authenticated' })
    await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS * 4))
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(gateway.getTotalConnectionCount()).toBe(0)
    expect(tableCalls.filter((c) => c.table === 'bot_presence' && c.method === 'upsert')).toEqual([])
  })
})

describe('heartbeat timeout', () => {
  const HEARTBEAT_MS = 100

  beforeEach(() => {
    gateway.shutdown()
    wss.removeAllListeners('connection')
    mocks.config.websocket.heartbeatInterval = HEARTBEAT_MS
    gateway = new WebSocketGateway(wss)
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
  })

  /** Session ids the server-side close handler wrote offline. */
  function offlineSessions(): unknown[] {
    const sessions: unknown[] = []
    let offline = false
    for (const c of tableCalls) {
      if (c.table !== 'bot_presence') continue
      if (c.method === 'update') offline = c.args[0]?.status === 'offline'
      else if (offline && c.method === 'eq' && c.args[0] === 'gateway_session_id') sessions.push(c.args[1])
    }
    return sessions
  }

  it('closes a live connection that stops heartbeating with 1000', async () => {
    const { ws } = await identify(TOKEN)
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.once('close', (code, raw) => resolve({ code, reason: raw.toString() })),
    )

    expect(await closed).toEqual({ code: 1000, reason: 'Heartbeat timeout' })
    expect(gateway.isBotConnected(BOT_ID)).toBe(false)
  })

  // A peer that never answers the close frame: with close() alone, ws holds the socket and
  // defers the close handler for its 30 s closing-handshake timeout.
  it('releases a dead peer at once', async () => {
    const { ws, event } = await identify(TOKEN)
    ;(ws as unknown as { _socket: { pause(): void } })._socket.pause()

    await vi.waitFor(() => expect(offlineSessions()).toContain(event.frame.d.session_id), { timeout: 2_000 })
    expect(gateway.isBotConnected(BOT_ID)).toBe(false)
  })

  it('keeps a connection that heartbeats', async () => {
    const { ws } = await identify(TOKEN)
    const beat = setInterval(() => ws.send(JSON.stringify({ op: 1 })), HEARTBEAT_MS / 2)
    try {
      await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_MS * 6))
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(gateway.isBotConnected(BOT_ID)).toBe(true)
    } finally {
      clearInterval(beat)
    }
  })
})

describe('gateway frame limit', () => {
  function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise((resolve) => ws.once('close', (code, raw) => resolve({ code, reason: raw.toString() })))
  }

  /** Resolves after `n` heartbeat ACKs. */
  function acks(ws: WebSocket, n: number): Promise<void> {
    return new Promise((resolve) => {
      let seen = 0
      const onMessage = (raw: unknown) => {
        if (JSON.parse(String(raw)).op !== 11) return
        seen += 1
        if (seen === n) {
          ws.off('message', onMessage)
          resolve()
        }
      }
      ws.on('message', onMessage)
    })
  }

  it('allows 120 frames per 60 s and refuses the next until the oldest leaves the window', () => {
    const limiter = new FrameRateLimiter()
    const t0 = 1_700_000_000_000
    for (let i = 0; i < FRAME_LIMIT; i++) expect(limiter.hit(t0 + i)).toBe(true)
    expect(limiter.hit(t0 + FRAME_LIMIT)).toBe(false)
    expect(limiter.hit(t0 + FRAME_WINDOW_MS - 1)).toBe(false)
    expect(limiter.hit(t0 + FRAME_WINDOW_MS)).toBe(true)
    expect(limiter.hit(t0 + FRAME_WINDOW_MS)).toBe(false)
    expect(limiter.hit(t0 + FRAME_WINDOW_MS + 1)).toBe(true)
  })

  it('closes with 4008 on the frame past the limit, not counting heartbeats', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const { ws } = await identify(TOKEN)
    const close = closed(ws)

    // IDENTIFY was the first counted frame.
    for (let i = 1; i < FRAME_LIMIT; i++) ws.send(JSON.stringify({ op: 7, d: { updates: [] } }))
    const acked = acks(ws, 30)
    for (let i = 0; i < 30; i++) ws.send(JSON.stringify({ op: 1 }))
    await acked
    expect(ws.readyState).toBe(WebSocket.OPEN)

    ws.send(JSON.stringify({ op: 7, d: { updates: [] } }))
    expect(await close).toEqual({ code: 4008, reason: 'rate limited' })
    await vi.waitFor(() => expect(gateway.getConnectedBotCount()).toBe(0))
  })

  it('counts frames per connection', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    const first = await identify(TOKEN)
    const second = await identify(TOKEN)
    const close = closed(first.ws)

    for (let i = 1; i <= FRAME_LIMIT; i++) first.ws.send(JSON.stringify({ op: 7, d: { updates: [] } }))
    expect((await close).code).toBe(4008)

    second.ws.send(JSON.stringify({ op: 1 }))
    expect((await nextEvent(second.ws)).frame).toEqual({ op: 11 })
  })
})

describe('session revalidation', () => {
  const TOKEN_ROW = {
    id: '00000000-0000-0000-0000-0000000000f1',
    bot_id: BOT_ID,
    token_hash: TOKEN_SHA256,
    is_active: true,
    revoked_at: null,
    expires_at: null,
  }

  function seed() {
    const db = new FakeDb({
      bot_tokens: [TOKEN_ROW],
      bots: [{ id: BOT_ID, username: 'testbot', is_active: true }],
      bot_presence: [],
    })
    mocks.from.mockImplementation((table: string) => db.from(table))
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    return db
  }

  function closeOf(ws: WebSocket, timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no close within ${timeoutMs}ms`)), timeoutMs)
      ws.once('close', (code, reason) => {
        clearTimeout(timer)
        resolve({ code, reason: reason.toString() })
      })
    })
  }

  /** The server-side close handler has run: it writes status offline to bot_presence. */
  async function serverClosed(db: FakeDb) {
    await vi.waitFor(() =>
      expect(db.writesTo('bot_presence', 'update').some((w) => w.rows.some((r) => r.status === 'offline'))).toBe(true),
    )
  }

  const revocations: Array<[string, (db: FakeDb) => void, string]> = [
    ['the token is revoked', (db) => Object.assign(db.rows('bot_tokens')[0], { is_active: false, revoked_at: new Date().toISOString() }), 'Token revoked'],
    ['the token row is gone', (db) => db.rows('bot_tokens').splice(0), 'Token revoked'],
    ['the token has expired', (db) => Object.assign(db.rows('bot_tokens')[0], { expires_at: '2020-01-01T00:00:00Z' }), 'Token expired'],
    ['the bot is deactivated', (db) => Object.assign(db.rows('bots')[0], { is_active: false }), 'Bot inactive'],
    ['the bot is deleted', (db) => db.rows('bots').splice(0), 'Bot inactive'],
  ]

  for (const [when, mutate, reason] of revocations) {
    it(`closes an open session with 4004 when ${when}`, async () => {
      const db = seed()
      const { ws, event } = await identify(TOKEN)
      expect(event.frame.t).toBe('READY')

      mutate(db)
      const closed = closeOf(ws)
      await gateway.revalidateSessions()

      expect(await closed).toEqual({ code: 4004, reason })
      expect(gateway.isBotConnected(BOT_ID)).toBe(false)
      await serverClosed(db)
    })
  }

  it('keeps a session whose token and bot are valid', async () => {
    seed()
    const { ws } = await identify(TOKEN)
    await gateway.revalidateSessions()

    expect(ws.readyState).toBe(WebSocket.OPEN)
    expect(gateway.isBotConnected(BOT_ID)).toBe(true)
  })

  // A database hiccup must not disconnect every bot; 4004 tells clients not to reconnect.
  it('closes nothing when the lookup fails', async () => {
    const db = seed()
    const { ws } = await identify(TOKEN)
    db.rows('bot_tokens').splice(0)
    db.failures.bot_tokens = { message: 'connection reset' }
    await gateway.revalidateSessions()

    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('runs on the configured interval', async () => {
    gateway.shutdown()
    wss.removeAllListeners('connection')
    mocks.config.websocket.revalidateIntervalMs = 50
    gateway = new WebSocketGateway(wss)

    const db = seed()
    const { ws } = await identify(TOKEN)
    const closed = closeOf(ws)
    db.rows('bot_tokens')[0].is_active = false

    expect(await closed).toEqual({ code: 4004, reason: 'Token revoked' })
    await serverClosed(db)
  })

  it('reads revocation from revoked_at where bot_tokens has no is_active column', () => {
    const conn = { botId: BOT_ID, tokenHash: TOKEN_SHA256 }
    const { is_active: _dropped, ...stagingRow } = TOKEN_ROW
    const bots = [{ id: BOT_ID, is_active: true }]

    expect(sessionRevocationReason(conn, [stagingRow], bots, Date.now())).toBeNull()
    expect(
      sessionRevocationReason(conn, [{ ...stagingRow, revoked_at: '2026-10-01T00:00:00Z' }], bots, Date.now()),
    ).toBe('Token revoked')
  })
})

describe('bridge data registration (op 6)', () => {
  const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
  const OTHER_SERVER = '00000000-0000-0000-0000-00000000005b'
  const GENERAL = '00000000-0000-0000-0000-0000000000c1'
  const MODS_ONLY = '00000000-0000-0000-0000-0000000000c2'
  const ELSEWHERE = '00000000-0000-0000-0000-0000000000c9'
  const EVERYONE_ROLE = '00000000-0000-0000-0000-0000000000e0'
  const MEMBER = { id: '80351110224678912', username: 'alice', displayName: 'Alice', avatarUrl: '', source: 'discord' }
  const conn = { botId: BOT_ID, username: 'bridge', scopes: [], lastHeartbeat: 0, sessionId: 's', tokenHash: 'h' }

  function seed(install: Record<string, unknown> = {}, bridgePlatform: string | null = null) {
    const db = new FakeDb({
      bots: [{ id: BOT_ID, bridge_platform: bridgePlatform }],
      channels: [
        { id: GENERAL, server_id: SERVER_ID },
        { id: MODS_ONLY, server_id: SERVER_ID },
        { id: ELSEWHERE, server_id: OTHER_SERVER },
      ],
      server_roles: [{ id: EVERYONE_ROLE, server_id: SERVER_ID, permissions: 122646786, is_default: true }],
      channel_permission_overrides: [
        { id: 'ov1', channel_id: MODS_ONLY, role_id: EVERYONE_ROLE, user_id: null, allow_permissions: 0, deny_permissions: 2 },
      ],
      bot_server_permissions: [
        { id: 'i1', bot_id: BOT_ID, server_id: SERVER_ID, is_active: true, read_messages: true, ...install },
      ],
    })
    mocks.from.mockImplementation((table: string) => db.from(table))
    return db
  }

  const register = () =>
    (gateway as any).handleBridgeDataRegistration(conn, {
      channels: [{ harmonyChannelId: GENERAL }, { harmonyChannelId: MODS_ONLY }, { harmonyChannelId: ELSEWHERE }],
      members: [MEMBER],
    })

  const MATRIX_MEMBER = { id: '@sam:example.org', username: 'sam', displayName: 'Sam', avatarUrl: '', source: 'matrix' }
  const registerMatrix = (connection = conn, members = [MATRIX_MEMBER]) =>
    (gateway as any).handleBridgeDataRegistration(connection, { platform: 'matrix', channels: [{ harmonyChannelId: GENERAL, members }] })

  it('lists Matrix identities only while bridge_channel_platform answers matrix, read through its 10 s cache', async () => {
    seed({}, 'matrix'); mocks.rpc.mockResolvedValue({ data: 'matrix', error: null })
    await registerMatrix()
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([MATRIX_MEMBER])
    expect(await gateway.getAuthorizedBridgedUsers([GENERAL])).toEqual([MATRIX_MEMBER])
    mocks.rpc.mockResolvedValue({ data: null, error: null })
    expect(await gateway.getAuthorizedBridgedUsers([GENERAL])).toEqual([MATRIX_MEMBER])
    forgetBridgeConsent()
    expect(await gateway.getAuthorizedBridgedUsers([GENERAL])).toEqual([])
  })

  it('cannot inject Matrix members through an ordinary legacy registration', async () => {
    seed()
    await (gateway as any).handleBridgeDataRegistration(conn, { channels: [{ harmonyChannelId: GENERAL, members: [MATRIX_MEMBER] }] })
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
    mocks.rpc.mockResolvedValue({ data: null, error: null })
    await registerMatrix()
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
  })

  it.each([undefined, 'discord', 0, null, false])('never lets a durable Matrix bot downgrade to the legacy path (%s)', async platform => {
    seed({}, 'matrix')
    mocks.rpc.mockResolvedValue({ data: null, error: null })
    await (gateway as any).handleBridgeDataRegistration(conn, { platform, channels: [{ harmonyChannelId: GENERAL, members: [
      { id: GENERAL, username: 'fake-native', source: 'discord', harmonyRoleIds: ['admin'] },
    ] }] })
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
    expect(await gateway.getAuthorizedBridgedUsers([GENERAL])).toEqual([])
  })

  it.each([0, null, false])('rejects a malformed legacy platform rather than coercing it (%s)', async platform => {
    seed()
    await (gateway as any).handleBridgeDataRegistration(conn, { platform, channels: [{ harmonyChannelId: GENERAL, members: [MEMBER] }] })
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
  })

  it('rejects an unknown durable platform rather than treating it as legacy Discord', async () => {
    seed({}, 'unknown')
    await register()
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
  })

  it('keeps separate snapshots for Discord and Matrix bots sharing a channel', async () => {
    const db = seed()
    await register()
    const other = { ...conn, botId: '00000000-0000-0000-0000-0000000000b2' }
    db.rows('bot_server_permissions').push({ bot_id: other.botId, server_id: SERVER_ID, is_active: true, read_messages: true })
    db.rows('bots').push({ id: other.botId, bridge_platform: 'matrix' })
    mocks.rpc.mockResolvedValue({ data: 'matrix', error: null })
    await registerMatrix(other)
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([MEMBER, MATRIX_MEMBER])
    ;(gateway as any).cleanupBotBridgeData(other.botId)
    expect(gateway.getBridgedUsers(GENERAL)).toEqual([MEMBER])
  })

  it('fails a frontend read closed when the Matrix registration lookup fails', async () => {
    seed({}, 'matrix'); mocks.rpc.mockResolvedValue({ data: 'matrix', error: null }); await registerMatrix()
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } })
    forgetBridgeConsent()
    await expect(gateway.getAuthorizedBridgedUsers([GENERAL])).rejects.toThrow('Bridge registration unavailable')
  })

  it('sanitizes Matrix member data without native roles, forged IDs, URLs or credentials', () => {
    expect(matrixMembers([{ ...MATRIX_MEMBER, harmonyRoleIds: ['admin'], roles: [{ id: 'root' }], token: 'secret' }])).toEqual([MATRIX_MEMBER])
    expect(matrixMembers([{ ...MATRIX_MEMBER, id: GENERAL }, { ...MATRIX_MEMBER, avatarUrl: 'https://token:secret@evil.example/a' }, { ...MATRIX_MEMBER, username: '' }])).toEqual([])
    expect(matrixMembers([{ ...MATRIX_MEMBER, avatarUrl: null }])).toEqual([MATRIX_MEMBER])
    expect(matrixMembers(Array(1001).fill(MATRIX_MEMBER))).toEqual([])
  })

  it('keeps channels the bot sees and drops hidden ones and other servers', async () => {
    seed()
    await register()

    expect(gateway.getBridgedUsers(GENERAL)).toEqual([MEMBER])
    expect(gateway.getBridgedUsers(MODS_ONLY)).toEqual([])
    expect(gateway.getBridgedUsers(ELSEWHERE)).toEqual([])
  })

  it('keeps a hidden channel named in allowed_channel_ids', async () => {
    seed({ allowed_channel_ids: [GENERAL, MODS_ONLY] })
    await register()

    expect(gateway.getBridgedUsers(MODS_ONLY)).toEqual([MEMBER])
  })

  it('drops every channel when visibility cannot be established', async () => {
    seed()
    const db = new FakeDb({})
    db.failures.channel_permission_overrides = { message: 'connection reset' }
    const from = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) =>
      table === 'channel_permission_overrides' ? db.from(table) : from(table),
    )
    await register()

    expect(gateway.getBridgedUsers(GENERAL)).toEqual([])
  })
})

describe('bridge data registration (op 6) across servers', () => {
  const SERVER_A = '00000000-0000-0000-0000-00000000006a'
  const SERVER_B = '00000000-0000-0000-0000-00000000006b'
  const CHANNEL_A = '00000000-0000-0000-0000-0000000006c1'
  const CHANNEL_A2 = '00000000-0000-0000-0000-0000000006c2'
  const CHANNEL_B = '00000000-0000-0000-0000-0000000006c3'
  const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const ALICE = { id: '80351110224678912', username: 'alice', displayName: 'Alice', avatarUrl: '', source: 'discord' }
  const BOB = { id: '80351110224678913', username: 'bob', displayName: 'Bob', avatarUrl: '', source: 'discord' }
  const conn = { botId: BOT_ID, username: 'bridge', scopes: [], lastHeartbeat: 0, sessionId: 's', tokenHash: 'h' }
  let db: FakeDb

  /** PostgREST refuses an `in` list holding a value its uuid column cannot parse. */
  function strictFrom(table: string) {
    const query = db.from(table)
    const inFilter = query.in.bind(query)
    ;(query as any).in = (column: string, values: readonly unknown[]) => {
      if (column === 'id' && table === 'channels' && values.some((v) => typeof v !== 'string' || !UUID_SHAPE.test(v))) {
        return Promise.resolve({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } })
      }
      return inFilter(column, values)
    }
    return query
  }

  beforeEach(() => {
    db = new FakeDb({
      bots: [{ id: BOT_ID, bridge_platform: null }],
      channels: [
        { id: CHANNEL_A, server_id: SERVER_A },
        { id: CHANNEL_A2, server_id: SERVER_A },
        { id: CHANNEL_B, server_id: SERVER_B },
      ],
      server_roles: [
        { id: 'ea', server_id: SERVER_A, permissions: 122646786, is_default: true },
        { id: 'eb', server_id: SERVER_B, permissions: 122646786, is_default: true },
      ],
      channel_permission_overrides: [],
      bot_server_permissions: [
        { id: 'ia', bot_id: BOT_ID, server_id: SERVER_A, is_active: true, read_messages: true },
        { id: 'ib', bot_id: BOT_ID, server_id: SERVER_B, is_active: true, read_messages: true },
      ],
    })
    mocks.from.mockImplementation(strictFrom)
  })

  const register = (d: unknown) => (gateway as any).handleBridgeDataRegistration(conn, d)

  // v1 HarmonyClient.registerBridgeData sends the first guild's members at the root and every
  // channel's own list, empty for a guild whose members are not cached yet.
  it('keeps one guild\'s members out of another server\'s channels', async () => {
    await register({
      channels: [
        { harmonyChannelId: CHANNEL_A, discordChannelId: '1', members: [ALICE] },
        { harmonyChannelId: CHANNEL_B, discordChannelId: '2', members: [] },
      ],
      members: [ALICE],
    })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([ALICE])
    expect(gateway.getBridgedUsers(CHANNEL_B)).toEqual([])
    expect(gateway.getBridgedUsersForServer([CHANNEL_B])).toEqual([])
  })

  it('applies root members to channels without a list of their own in one server', async () => {
    await register({ channels: [{ harmonyChannelId: CHANNEL_A }, { harmonyChannelId: CHANNEL_A2 }], members: [ALICE] })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([ALICE])
    expect(gateway.getBridgedUsers(CHANNEL_A2)).toEqual([ALICE])
  })

  it('ignores root members that would span servers', async () => {
    await register({ channels: [{ harmonyChannelId: CHANNEL_A }, { harmonyChannelId: CHANNEL_B }], members: [ALICE] })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([])
    expect(gateway.getBridgedUsers(CHANNEL_B)).toEqual([])
  })

  it('drops a mapping that is not a uuid and keeps the rest', async () => {
    await register({
      channels: [
        { harmonyChannelId: 'general', members: [BOB] },
        { harmonyChannelId: CHANNEL_A, members: [ALICE] },
      ],
    })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([ALICE])
    expect(gateway.getBridgedUsers('general')).toEqual([])
  })

  it('keeps the previous registration when a lookup fails', async () => {
    await register({ channels: [{ harmonyChannelId: CHANNEL_A, members: [ALICE] }] })
    db.failures.bot_server_permissions = { message: 'connection reset' }
    await register({ channels: [{ harmonyChannelId: CHANNEL_A, members: [BOB] }] })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([ALICE])
  })

  it('replaces the previous registration', async () => {
    await register({ channels: [{ harmonyChannelId: CHANNEL_A, members: [ALICE] }, { harmonyChannelId: CHANNEL_B, members: [BOB] }] })
    await register({ channels: [{ harmonyChannelId: CHANNEL_A, members: [BOB] }] })

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([BOB])
    expect(gateway.getBridgedUsers(CHANNEL_B)).toEqual([])
  })
})

describe('bridge presence deltas (op 7)', () => {
  const SERVER_A = '00000000-0000-0000-0000-00000000007a'
  const CHANNEL_A = '00000000-0000-0000-0000-0000000007c1'
  const CHANNEL_A2 = '00000000-0000-0000-0000-0000000007c2'
  const OTHER_BOT = '00000000-0000-0000-0000-0000000000b7'
  const ALICE_ID = '80351110224678912'
  const BOB_ID = '80351110224678913'
  const member = (id: string, name: string) => ({
    id, username: name, displayName: name, avatarUrl: '', source: 'discord',
    presenceStatus: 'offline', customStatus: null,
  })
  const conn = (botId: string) => ({ botId, username: 'bridge', scopes: [], lastHeartbeat: 0, sessionId: 's', tokenHash: 'h' })
  const register = (botId: string, d: unknown) => (gateway as any).handleBridgeDataRegistration(conn(botId), d)

  beforeEach(() => {
    const db = new FakeDb({
      bots: [{ id: BOT_ID, bridge_platform: null }, { id: OTHER_BOT, bridge_platform: null }],
      channels: [
        { id: CHANNEL_A, server_id: SERVER_A },
        { id: CHANNEL_A2, server_id: SERVER_A },
      ],
      server_roles: [{ id: 'ea', server_id: SERVER_A, permissions: 122646786, is_default: true }],
      channel_permission_overrides: [],
      bot_server_permissions: [
        { id: 'ia', bot_id: BOT_ID, server_id: SERVER_A, is_active: true, read_messages: true },
        { id: 'io', bot_id: OTHER_BOT, server_id: SERVER_A, is_active: true, read_messages: true },
      ],
    })
    mocks.from.mockImplementation((table: string) => db.from(table))
  })

  const statusOf = (channelId: string, id: string) => gateway.getBridgedUsers(channelId).find((u) => u.id === id)

  it('updates the status and custom status of a registered member in every channel holding it', async () => {
    await register(BOT_ID, {
      channels: [
        { harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice'), member(BOB_ID, 'bob')] },
        { harmonyChannelId: CHANNEL_A2, members: [member(ALICE_ID, 'alice')] },
      ],
    })

    const changed = gateway.applyBridgePresence(BOT_ID, {
      updates: [{ id: ALICE_ID, presenceStatus: 'busy', customStatus: { text: 'shipping', emoji: '🚀' } }],
    })

    expect(changed).toBe(2)
    for (const channel of [CHANNEL_A, CHANNEL_A2]) {
      expect(statusOf(channel, ALICE_ID)).toMatchObject({ presenceStatus: 'busy', customStatus: { text: 'shipping', emoji: '🚀' } })
    }
    expect(statusOf(CHANNEL_A, BOB_ID)).toMatchObject({ presenceStatus: 'offline', customStatus: null })
    expect(gateway.getBridgedUsersForServer([CHANNEL_A, CHANNEL_A2]).find((u) => u.id === ALICE_ID)?.presenceStatus).toBe('busy')
  })

  it('updates members of the shared root list once and every channel sees it', async () => {
    await register(BOT_ID, {
      channels: [{ harmonyChannelId: CHANNEL_A }, { harmonyChannelId: CHANNEL_A2 }],
      members: [member(ALICE_ID, 'alice')],
    })

    expect(gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, presenceStatus: 'online' }] })).toBe(1)
    expect(statusOf(CHANNEL_A, ALICE_ID)?.presenceStatus).toBe('online')
    expect(statusOf(CHANNEL_A2, ALICE_ID)?.presenceStatus).toBe('online')
  })

  it('keeps a field the delta leaves out and clears a custom status sent as null', async () => {
    await register(BOT_ID, {
      channels: [{ harmonyChannelId: CHANNEL_A, members: [{ ...member(ALICE_ID, 'alice'), customStatus: { text: 'away', emoji: null } }] }],
    })

    gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, presenceStatus: 'away' }] })
    expect(statusOf(CHANNEL_A, ALICE_ID)).toMatchObject({ presenceStatus: 'away', customStatus: { text: 'away', emoji: null } })

    gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, customStatus: null }] })
    expect(statusOf(CHANNEL_A, ALICE_ID)).toMatchObject({ presenceStatus: 'away', customStatus: null })
  })

  it('ignores members outside the registration and malformed entries', async () => {
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })

    const changed = gateway.applyBridgePresence(BOT_ID, {
      updates: [
        { id: '99999999999999999', presenceStatus: 'online' },
        { id: ALICE_ID, presenceStatus: 'invisible' },
        { id: 'alice', presenceStatus: 'online' },
        null,
        'online',
      ],
    })

    expect(changed).toBe(0)
    expect(statusOf(CHANNEL_A, ALICE_ID)?.presenceStatus).toBe('offline')
    expect(gateway.applyBridgePresence(BOT_ID, { updates: 'all' })).toBe(0)
    expect(gateway.applyBridgePresence(BOT_ID, null)).toBe(0)
  })

  it('changes nothing another bot registered', async () => {
    await register(OTHER_BOT, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })

    expect(gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, presenceStatus: 'online' }] })).toBe(0)
    expect(statusOf(CHANNEL_A, ALICE_ID)?.presenceStatus).toBe('offline')
  })

  it('applies to the members of the latest registration', async () => {
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice2')] }] })

    expect(gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, presenceStatus: 'online' }] })).toBe(1)
    expect(statusOf(CHANNEL_A, ALICE_ID)).toMatchObject({ username: 'alice2', presenceStatus: 'online' })
  })

  it('takes op 7 frames from an identified bridge and none from an unidentified socket', async () => {
    mocks.rpc.mockResolvedValue({ data: VALID_VERIFICATION, error: null })
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })

    const stranger = await connect()
    stranger.send(JSON.stringify({ op: 7, d: { updates: [{ id: ALICE_ID, presenceStatus: 'busy' }] } }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(statusOf(CHANNEL_A, ALICE_ID)?.presenceStatus).toBe('offline')

    const { ws } = await identify(TOKEN)
    ws.send(JSON.stringify({ op: 7, d: { updates: [{ id: ALICE_ID, presenceStatus: 'online' }] } }))
    await vi.waitFor(() => expect(statusOf(CHANNEL_A, ALICE_ID)?.presenceStatus).toBe('online'))
    expect(ws.readyState).toBe(WebSocket.OPEN)

    // The server-side close handler writes bot_presence; it runs before the mocks are restored.
    ws.close()
    await vi.waitFor(() => expect(gateway.getConnectedBotCount()).toBe(0))
  })

  it('keeps the registration while another connection of the bot is open', async () => {
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })
    const live = new WebSocket('ws://127.0.0.1:1')
    live.on('error', () => {})
    ;(gateway as any).connections.set(live, { ...conn(BOT_ID), sessionId: 'newer' })

    ;(gateway as any).handleBotDisconnect({ ...conn(BOT_ID), sessionId: 'older' })

    expect(gateway.getBridgedUsers(CHANNEL_A).map((u) => u.id)).toEqual([ALICE_ID])
    ;(gateway as any).connections.delete(live)
  })

  it('forgets the registration when the last connection of the bot closes', async () => {
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })

    ;(gateway as any).handleBotDisconnect(conn(BOT_ID))

    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([])
  })

  it('forgets the registration index when the bot disconnects', async () => {
    await register(BOT_ID, { channels: [{ harmonyChannelId: CHANNEL_A, members: [member(ALICE_ID, 'alice')] }] })
    ;(gateway as any).cleanupBotBridgeData(BOT_ID)

    expect(gateway.applyBridgePresence(BOT_ID, { updates: [{ id: ALICE_ID, presenceStatus: 'online' }] })).toBe(0)
    expect(gateway.getBridgedUsers(CHANNEL_A)).toEqual([])
  })

  it('bounds custom status text and emoji', () => {
    const [delta] = parsePresenceDeltas({
      updates: [{ id: ALICE_ID, customStatus: { text: 'x'.repeat(500), emoji: 'e'.repeat(500) } }],
    })
    expect(delta.customStatus).toEqual({ text: 'x'.repeat(128), emoji: 'e'.repeat(64) })
    expect(parsePresenceDeltas({ updates: [{ id: ALICE_ID, customStatus: { emoji: '🔥' } }] })).toEqual([])
  })
})

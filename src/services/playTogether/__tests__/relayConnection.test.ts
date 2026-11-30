import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from '@supabase/supabase-js'

// A token that cannot be refreshed while GoTrue or the network is away ends nothing: auth-js keeps the
// stored session, and the connection is tried again. Signed out, it is final.

const auth = vi.hoisted(() => {
  const listeners = new Set<(event: string, session: unknown) => void>()
  return {
    answers: [] as Array<() => Promise<unknown>>,
    listeners,
    listener: (event: string, session: unknown) => { for (const l of [...listeners]) l(event, session) },
    asked: 0,
  }
})
vi.mock('@/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => {
        auth.asked++
        return (auth.answers.length > 1 ? auth.answers.shift()! : auth.answers[0])()
      },
      onAuthStateChange: (listener: typeof auth.listener) => {
        auth.listeners.add(listener)
        return { data: { subscription: { unsubscribe: () => auth.listeners.delete(listener) } } }
      },
    },
  },
}))
vi.mock('../catalog', () => ({ activityRelayUrl: () => 'wss://relay.test/socket', instanceOrigin: () => '' }))
const remote = vi.hoisted(() => ({ answers: [] as Array<() => Promise<unknown>>, asked: 0 }))
vi.mock('../sessions', async (load) => ({
  ...(await load<typeof import('../sessions')>()),
  remoteTicket: () => {
    remote.asked++
    return (remote.answers.length > 1 ? remote.answers.shift()! : remote.answers[0])()
  },
}))

import { RelayConnection, ticketRelayAuth, type FinalReason } from '../relayConnection'
import { ActivityError, type RemoteTicket } from '../sessions'

class FakeSocket {
  static OPEN = 1
  static CONNECTING = 0
  static made: FakeSocket[] = []
  readyState = 0
  sent: Array<Record<string, unknown>> = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(public url: string) { FakeSocket.made.push(this) }
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3 }
  open() { this.readyState = 1; this.onopen?.() }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }) }
  drop(code: number) { this.readyState = 3; this.onclose?.({ code }) }
}

const session = (token = 'token') => async () => ({ data: { session: { access_token: token } }, error: null })
const refused = (error: unknown) => async () => ({ data: { session: null }, error })

let statuses: string[]
let finals: FinalReason[]
let connection: RelayConnection

function start(...answers: Array<() => Promise<unknown>>) {
  auth.answers = answers
  connection = new RelayConnection('s1', {
    frame: () => {}, clock: () => {}, status: (s) => statuses.push(s), final: (r) => finals.push(r),
  })
  connection.start()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.made = []
  statuses = []
  finals = []
  auth.asked = 0
})

afterEach(() => {
  connection.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a relay connection whose token cannot be refreshed', () => {
  it.each([
    ['the network is away', refused(new AuthRetryableFetchError('Failed to fetch', 0))],
    ['GoTrue answers 503', refused(new AuthRetryableFetchError('Service Unavailable', 503))],
    ['GoTrue answers 500', refused(new AuthApiError('Internal error', 500, 'unexpected_failure'))],
    ['getSession itself fails', async () => { throw new TypeError('Failed to fetch') }],
    ['auth-js cannot take its lock', async () => { throw Object.assign(new Error('Acquiring an exclusive Navigator LockManager lock timed out'), { isAcquireTimeout: true }) }],
  ])('after a 4013, while %s: tried again with backoff, then connected', async (_what, away) => {
    start(session(), away, away, session('refreshed'))
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.made[0].open()
    FakeSocket.made[0].drop(4013)
    await vi.advanceTimersByTimeAsync(500)
    expect(auth.asked).toBe(2)
    expect(finals).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(auth.asked).toBe(3)
    expect(FakeSocket.made).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(FakeSocket.made).toHaveLength(2)
    FakeSocket.made[1].open()
    expect(FakeSocket.made[1].sent[0]).toMatchObject({ op: 'hello', token: 'refreshed', session: 's1' })
    FakeSocket.made[1].receive({ op: 'welcome', serverTime: Date.now() })
    expect(statuses).toEqual(['reconnecting', 'offline', 'offline', 'connected'])
    expect(finals).toEqual([])
  })

  it('from the start, is tried again too', async () => {
    start(refused(new AuthRetryableFetchError('Failed to fetch', 0)), session())
    await vi.advanceTimersByTimeAsync(0)
    expect(statuses).toEqual(['reconnecting'])
    await vi.advanceTimersByTimeAsync(500)
    expect(FakeSocket.made).toHaveLength(1)
    expect(finals).toEqual([])
  })

  it.each([
    ['signed out', refused(null)],
    ['with a session GoTrue no longer knows', refused(new AuthSessionMissingError())],
    ['with a refresh token GoTrue refuses', refused(new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found'))],
  ])('%s, it is over', async (_what, answer) => {
    start(session(), answer)
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.made[0].drop(4013)
    await vi.advanceTimersByTimeAsync(500)
    expect(finals).toEqual([{ kind: 'unauthorized' }])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(auth.asked).toBe(2)
  })

  it('a sign-out during the backoff ends it', async () => {
    start(session(), refused(new AuthRetryableFetchError('Failed to fetch', 0)))
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.made[0].drop(4013)
    await vi.advanceTimersByTimeAsync(500)
    auth.listener('SIGNED_OUT', null)
    expect(finals).toEqual([{ kind: 'closed' }])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(auth.asked).toBe(2)
  })
})

describe('a relay connection to another instance\'s relay', () => {
  const ticket = (token: string, expiresIn = 600_000): RemoteTicket => ({
    ticket: token, expiresAt: Date.now() + expiresIn, host: 'host.test',
    relay: { url: 'wss://host.test/api/federation/activities/socket', versions: [1] },
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: '1.0.0', entrySha256: null, minPlayers: 2, maxPlayers: 16 },
  })

  function startRemote(first: RemoteTicket, ...answers: Array<() => Promise<unknown>>) {
    remote.answers = answers
    remote.asked = 0
    auth.answers = [session()]
    connection = new RelayConnection('s1', {
      frame: () => {}, clock: () => {}, status: (s) => statuses.push(s), final: (r) => finals.push(r),
    }, ticketRelayAuth('s1', first))
    connection.start()
  }

  it('says hello to the host\'s relay with the ticket it was given, without asking for another', async () => {
    startRemote(ticket('hat1.first'))
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeSocket.made[0].url).toBe('wss://host.test/api/federation/activities/socket')
    FakeSocket.made[0].open()
    expect(FakeSocket.made[0].sent[0]).toMatchObject({ op: 'hello', token: 'hat1.first', session: 's1' })
    expect(remote.asked).toBe(0)
    expect(auth.asked).toBe(0)
  })

  it('every 5 minutes sends a fresh ticket as auth', async () => {
    startRemote(ticket('hat1.first'), async () => ticket('hat1.second'))
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.made[0].open()
    FakeSocket.made[0].receive({ op: 'welcome', serverTime: Date.now() })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(FakeSocket.made[0].sent).toContainEqual({ op: 'auth', token: 'hat1.second' })
  })

  it('asks for a new ticket on a reconnect when the one it holds is about to expire', async () => {
    startRemote(ticket('hat1.first', 30_000), async () => ticket('hat1.fresh'))
    await vi.advanceTimersByTimeAsync(0)
    expect(remote.asked).toBe(1)
    FakeSocket.made[0].open()
    expect(FakeSocket.made[0].sent[0]).toMatchObject({ token: 'hat1.fresh' })
  })

  it('a host that cannot be reached is tried again; a refusal ends it', async () => {
    startRemote(ticket('hat1.first', 1_000),
      async () => { throw new ActivityError('HOST_UNREACHABLE') },
      async () => { throw new ActivityError('MEMBER_TIMED_OUT') })
    await vi.advanceTimersByTimeAsync(0)
    expect(statuses).toEqual(['reconnecting'])
    expect(finals).toEqual([])
    await vi.advanceTimersByTimeAsync(500)
    expect(finals).toEqual([{ kind: 'refused', refusal: 'MEMBER_TIMED_OUT' }])
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'

// The status belongs to the account (20261205200001_presence_platforms): a tab sends a choice
// once, through presence_set_status, its heartbeats carry no status, and it takes the status
// the heartbeat answers and the one presence:update carries on its own user channel.

const { ME, FRIEND } = vi.hoisted(() => ({
  ME: 'aaaaaaaa-0000-4000-8000-000000000001',
  FRIEND: 'bbbbbbbb-0000-4000-8000-000000000002',
}))

const db = vi.hoisted(() => {
  const calls: Array<{ fn: string; args: any }> = []
  const state = {
    /** user_presence.status of ME; null: no row. */
    chosen: 1 as number | null,
    /** Answers queued for the next presence_heartbeat calls, before `chosen`. */
    heartbeats: [] as Array<Promise<{ data: any; error: any }>>,
    setStatusError: null as { message: string } | null,
    profileStatus: 1,
  }
  return {
    calls, state,
    rpc: vi.fn(async (fn: string, args: any) => {
      calls.push({ fn, args })
      if (fn === 'get_presence') {
        const rows = state.chosen === null ? [] : [{ profile_id: ME, status: state.chosen, online: false, is_mobile: false }]
        return { data: rows.filter((r) => (args.p_profile_ids as string[]).includes(r.profile_id)), error: null }
      }
      if (fn === 'presence_heartbeat') return state.heartbeats.shift() ?? { data: state.chosen, error: null }
      if (fn === 'presence_set_status') {
        if (state.setStatusError) return { data: null, error: state.setStatusError }
        state.chosen = args.p_status
      }
      return { data: null, error: null }
    }),
  }
})
const userEvents = vi.hoisted(() => ({ handlers: {} as Record<string, (p: any) => void> }))
const stored = vi.hoisted(() => new Map<string, string>())

vi.mock('@/supabase', () => {
  const profilesQuery = (rows: any[]) => {
    const q: any = {
      select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
      single: async () => ({ data: rows[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: any) => resolve({ data: rows, error: null }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }
    return q
  }
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      rpc: db.rpc,
      from: () => profilesQuery([{ id: ME, username: 'me', status: db.state.profileStatus }]),
      channel: () => {
        const ch: any = { on: () => ch, subscribe: () => ch, unsubscribe: async () => 'ok' }
        return ch
      },
      removeChannel: vi.fn(async () => 'ok'),
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'jwt' } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    },
  }
})
vi.mock('@/services/UserEventChannel', () => ({
  userEventChannel: {
    on: (type: string, cb: (p: any) => void) => { userEvents.handlers[type] = cb; return () => { delete userEvents.handlers[type] } },
  },
}))
vi.mock('@/services/ActivityTracker', () => ({
  activityTracker: Object.assign(new EventTarget(), { startTracking: () => {}, stopTracking: () => {} }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  },
}))
vi.mock('@/services/realtimeMemberToken', () => ({ currentRealtimeToken: () => 'member-1', onMemberToken: () => () => {} }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const caps = vi.hoisted(() => ({ presencePlatforms: true }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms' || caps.presencePlatforms,
}))

import { userDataService } from '@/services/userDataService'
import { UserStatus } from '@/types'

const MINUTE = 60_000
const me = () => userDataService.getUser(ME)
const called = (fn: string) => db.calls.filter((c) => c.fn === fn)
const ownEvent = (payload: Record<string, unknown>) =>
  userEvents.handlers['presence:update']({ type: 'presence:update', user_id: ME, ...payload })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

async function start(chosen: number | null = 1) {
  await userDataService.cleanup()
  db.state.chosen = chosen
  db.state.heartbeats.length = 0
  db.state.setStatusError = null
  db.state.profileStatus = 1
  await userDataService.initialize(ME, 'me')
  db.calls.length = 0
}

beforeEach(async () => {
  stored.clear()
  caps.presencePlatforms = true
  await start()
})

describe('the account status', () => {
  it('a choice goes out once, through presence_set_status; no heartbeat carries a status', async () => {
    await userDataService.cleanup()
    vi.useFakeTimers()
    try {
      await start()
      await userDataService.updateCurrentUserStatus(UserStatus.Busy)
      await vi.advanceTimersByTimeAsync(5 * MINUTE)
    } finally {
      vi.useRealTimers()
    }
    expect(called('presence_set_status').map((c) => c.args)).toEqual([{ p_status: UserStatus.Busy }])
    expect(called('presence_heartbeat').length).toBeGreaterThanOrEqual(5)
    expect(called('presence_heartbeat').every((c) => !('p_status' in c.args))).toBe(true)
    expect(me()?.status).toBe(UserStatus.Busy)
  })

  it('takes the status the heartbeat answers: do not disturb chosen on another device', async () => {
    const changes: number[] = []
    const onChange = (e: Event) => changes.push((e as CustomEvent).detail.status)
    userDataService.addEventListener('status-changed', onChange)
    await userDataService.cleanup()
    vi.useFakeTimers()
    try {
      await start()
      db.state.chosen = UserStatus.Busy
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(me()?.status).toBe(UserStatus.Busy)
      await vi.advanceTimersByTimeAsync(3 * MINUTE)
    } finally {
      vi.useRealTimers()
      userDataService.removeEventListener('status-changed', onChange)
    }
    expect(changes).toEqual([UserStatus.Busy])
    expect(called('presence_set_status')).toEqual([])
    expect(called('presence_heartbeat').every((c) => !('p_status' in c.args))).toBe(true)
  })

  it('takes `chosen` of presence:update on its own user channel at once', () => {
    ownEvent({ online: false, status: 0, is_mobile: false, chosen: UserStatus.Invisible })
    expect(me()?.status).toBe(UserStatus.Invisible)
    expect(called('presence_set_status')).toEqual([])
  })

  it('its own published state without `chosen` changes nothing, nor does another profile\'s', () => {
    ownEvent({ online: true, status: UserStatus.Away, is_mobile: false })
    userEvents.handlers['presence:update']({ type: 'presence:update', user_id: FRIEND, online: true, status: 3, chosen: 3 })
    expect(me()?.status).toBe(UserStatus.Online)
  })

  it('a status chosen here is not undone by an answer or an event read before it settled', async () => {
    // The beat in flight answers the status as it was before the choice.
    const beat = deferred<{ data: any; error: any }>()
    db.state.heartbeats.push(beat.promise)
    const sent = (userDataService as any).publishPresence() as Promise<void>
    // The choice's own heartbeat waits for the one in flight.
    const choosing = userDataService.updateCurrentUserStatus(UserStatus.Busy)
    await vi.waitFor(() => expect(called('presence_set_status')).toHaveLength(1))
    beat.resolve({ data: UserStatus.Online, error: null })
    await choosing
    await sent
    expect(me()?.status).toBe(UserStatus.Busy)

    // An event of an earlier choice arrives while the next choice is on its way.
    const choice = deferred<{ data: any; error: any }>()
    db.rpc.mockImplementationOnce(async (fn: string, args: any) => {
      db.calls.push({ fn, args })
      return choice.promise
    })
    // profiles.status is written first; the queued answer is taken by presence_set_status.
    const picking = userDataService.updateCurrentUserStatus(UserStatus.Invisible)
    await vi.waitFor(() => expect(called('presence_set_status')).toHaveLength(2))
    ownEvent({ online: true, status: 3, is_mobile: false, chosen: UserStatus.Busy })
    expect(me()?.status).toBe(UserStatus.Invisible)
    db.state.chosen = UserStatus.Invisible
    choice.resolve({ data: null, error: null })
    await picking
    expect(me()?.status).toBe(UserStatus.Invisible)
  })

  it('a choice the server refuses is undone, and the caller told', async () => {
    db.state.setStatusError = { message: 'refused' }
    await expect(userDataService.updateCurrentUserStatus(UserStatus.Busy)).rejects.toThrow('refused')
    expect(me()?.status).toBe(UserStatus.Online)
  })

  it('opens with the account\'s status: an away chosen elsewhere stays away', async () => {
    await start(UserStatus.Away)
    expect(me()?.status).toBe(UserStatus.Away)
    expect(called('presence_set_status')).toEqual([])
  })

  it('a status kept in this browser from an earlier session does not replace the account\'s', async () => {
    stored.set('manual_status_flag', JSON.stringify({ wasManuallySet: true, manualStatus: UserStatus.Busy }))
    stored.set('user_status', String(UserStatus.Busy))
    await start(UserStatus.Online)
    expect(me()?.status).toBe(UserStatus.Online)
  })

  it('an account with no presence yet opens online', async () => {
    await start(null)
    expect(me()?.status).toBe(UserStatus.Online)
  })
})

describe('an instance without presence-platforms', () => {
  beforeEach(async () => {
    caps.presencePlatforms = false
    await start()
  })

  it('reads the status from the three-argument heartbeat and never calls presence_set_status', async () => {
    await userDataService.updateCurrentUserStatus(UserStatus.Busy)
    expect(called('presence_set_status')).toEqual([])
    expect(called('presence_heartbeat').at(-1)?.args).toEqual({ p_device_id: 'tab-1', p_status: UserStatus.Busy, p_is_mobile: false })
  })

  it('takes nothing from what the heartbeat answers', async () => {
    db.state.heartbeats.push(Promise.resolve({ data: UserStatus.Invisible, error: null }))
    await (userDataService as any).publishPresence()
    expect(me()?.status).toBe(UserStatus.Online)
  })
})

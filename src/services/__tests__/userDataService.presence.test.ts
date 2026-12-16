import { describe, it, expect, vi, beforeEach } from 'vitest'

// Presence comes from the database: this tab heartbeats its own presence, reads
// others through get_presence, and applies presence:update events. No Realtime
// Presence topic is opened, and profiles.status takes manual choices only. An Offline
// tab says so once; only profile and friends contexts are polled, while shown.

const { ME, FRIEND, STRANGER } = vi.hoisted(() => ({
  ME: 'aaaaaaaa-0000-4000-8000-000000000001',
  FRIEND: 'bbbbbbbb-0000-4000-8000-000000000002',
  STRANGER: 'cccccccc-0000-4000-8000-000000000003',
}))

const db = vi.hoisted(() => {
  const calls: Array<{ fn: string; args: any }> = []
  const updates: any[] = []
  const channels: Array<{
    topic: string
    handlers: Record<string, (p: any) => void>
    /** The subscribe callback; realtime-js calls it again on each of its own rejoins. */
    status?: (status: string, err?: Error) => void
    removed: boolean
  }> = []
  let presenceRows: any[] = []
  return {
    calls, updates, channels,
    setRows: (rows: any[]) => { presenceRows = rows },
    rpc: vi.fn(async (fn: string, args: any) => {
      calls.push({ fn, args })
      if (fn === 'get_presence') {
        return { data: presenceRows.filter((r) => (args.p_profile_ids as string[]).includes(r.profile_id)), error: null }
      }
      return { data: null, error: null }
    }),
  }
})
const userEvents = vi.hoisted(() => ({ handlers: {} as Record<string, (p: any) => void> }))

vi.mock('@/supabase', () => {
  const profilesQuery = (rows: any[]) => {
    const q: any = {
      select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
      single: async () => ({ data: rows[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: any) => resolve({ data: rows, error: null }),
      update: (patch: any) => { db.updates.push(patch); return { eq: async () => ({ error: null }) } },
    }
    return q
  }
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      rpc: db.rpc,
      from: () => profilesQuery([
        { id: ME, username: 'me', status: 1 },
        { id: FRIEND, username: 'friend', status: 1 },
        { id: STRANGER, username: 'stranger', status: 1 },
      ]),
      channel: (topic: string) => {
        const record: (typeof db.channels)[number] = { topic, handlers: {}, removed: false }
        db.channels.push(record)
        const ch: any = {
          on: (_t: string, f: { event: string }, cb: (p: any) => void) => { record.handlers[f.event] = cb; return ch },
          subscribe: (cb?: (status: string, err?: Error) => void) => { record.status = cb; return ch },
          unsubscribe: async () => 'ok',
          __record: record,
        }
        return ch
      },
      // realtime-js closes an unjoined channel inline.
      removeChannel: vi.fn(async (ch: any) => {
        ch.__record.removed = true
        ch.__record.status?.('CLOSED')
        return 'ok'
      }),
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
const input = vi.hoisted(() => ({ last: 0 }))
vi.mock('@/services/ActivityTracker', () => ({
  AWAY_AFTER_MS: 300_000,
  activityTracker: Object.assign(new EventTarget(), {
    startTracking: () => {}, stopTracking: () => {}, lastActivityAt: () => input.last,
  }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
const tokens = vi.hoisted(() => ({ current: 'member-1', listeners: new Set<(token: string) => void>() }))
vi.mock('@/services/realtimeMemberToken', () => ({
  currentRealtimeToken: () => tokens.current,
  onMemberToken: (listener: (token: string) => void) => {
    tokens.listeners.add(listener)
    return () => tokens.listeners.delete(listener)
  },
}))
/** What auth does on TOKEN_REFRESHED / SIGNED_IN once Realtime holds the token. */
const handOut = (token: string) => {
  tokens.current = token
  for (const listener of [...tokens.listeners]) listener(token)
}
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const caps = vi.hoisted(() => ({ presencePlatforms: true }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms' || caps.presencePlatforms,
}))

import { userDataService } from '@/services/userDataService'
import { activityTracker } from '@/services/ActivityTracker'
import { UserStatus } from '@/types'

const user = (id: string) => userDataService.getUser(id)

beforeEach(async () => {
  await userDataService.cleanup()
  db.calls.length = 0
  db.updates.length = 0
  db.channels.length = 0
  db.setRows([])
  await userDataService.initialize(ME, 'me')
})

describe('presence', () => {
  it('heartbeats this tab and opens no Realtime Presence topic', () => {
    expect(db.calls).toContainEqual({
      fn: 'presence_heartbeat',
      args: { p_device_id: 'tab-1', p_is_mobile: false, p_platform: 'web', p_idle: false },
    })
    expect(db.channels.map((c) => c.topic)).not.toContain('harmony-global-presence')
  })

  it('a profile read keeps the presence already cached: profiles.status is the manual choice', async () => {
    db.setRows([{ profile_id: FRIEND, status: UserStatus.Away, online: true, is_mobile: false }])
    await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
    expect(user(FRIEND)?.status).toBe(UserStatus.Away)
    await (userDataService as any).loadProfileRows([FRIEND])
    expect(user(FRIEND)).toMatchObject({ status: UserStatus.Away, isOnline: true })
  })

  describe('idle', () => {
    const lastHeartbeat = () => db.calls.filter((c) => c.fn === 'presence_heartbeat').at(-1)?.args
    const idle = async (value: boolean) => {
      activityTracker.dispatchEvent(new CustomEvent('idle-change', { detail: { idle: value } }))
      await vi.waitFor(() => expect(lastHeartbeat()?.p_idle ?? (lastHeartbeat()?.p_status === UserStatus.Away)).toBe(value))
    }

    it('marks this device idle and keeps the chosen status, at once and without a status write', async () => {
      await userDataService.initializeBackgroundFeatures()
      db.calls.length = 0
      await idle(true)
      expect(lastHeartbeat()).toEqual({ p_device_id: 'tab-1', p_is_mobile: false, p_platform: 'web', p_idle: true })
      expect(user(ME)).toMatchObject({ status: UserStatus.Online, isIdle: true })
      expect(db.updates).toEqual([])
      await idle(false)
      expect(lastHeartbeat()).toEqual({ p_device_id: 'tab-1', p_is_mobile: false, p_platform: 'web', p_idle: false })
      expect(user(ME)?.isIdle).toBe(false)
    })

    it('an idle device keeps checking in as idle, never offline', async () => {
      await userDataService.cleanup()
      vi.useFakeTimers()
      try {
        await userDataService.initialize(ME, 'me')
        await userDataService.initializeBackgroundFeatures()
        input.last = Date.now()
        activityTracker.dispatchEvent(new CustomEvent('idle-change', { detail: { idle: true } }))
        db.calls.length = 0
        await vi.advanceTimersByTimeAsync(60 * 60_000)
      } finally {
        vi.useRealTimers()
      }
      expect(db.calls.some((c) => c.fn === 'presence_offline')).toBe(false)
      const beats = db.calls.filter((c) => c.fn === 'presence_heartbeat')
      // A minute apart until fifteen minutes after the last input, five minutes apart after.
      expect(beats.length).toBe(14 + 9)
      expect(beats.every((c) => c.args.p_idle === true && !('p_status' in c.args))).toBe(true)
    })

    it('an instance without presence-platforms takes the three-argument call, the account status in it', async () => {
      caps.presencePlatforms = false
      try {
        await userDataService.initializeBackgroundFeatures()
        input.last = Date.now()
        db.calls.length = 0
        activityTracker.dispatchEvent(new CustomEvent('idle-change', { detail: { idle: true } }))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(user(ME)?.isIdle).toBe(true)
        expect(db.calls.filter((c) => c.fn === 'presence_heartbeat' || c.fn === 'presence_offline')).toEqual([])
        activityTracker.dispatchEvent(new CustomEvent('idle-change', { detail: { idle: false } }))
        await vi.waitFor(() => expect(lastHeartbeat()).toEqual({ p_device_id: 'tab-1', p_status: UserStatus.Online, p_is_mobile: false }))
      } finally {
        caps.presencePlatforms = true
      }
    })
  })

  it('reads a context through get_presence: a returned profile is online, any other offline', async () => {
    db.setRows([{ profile_id: FRIEND, status: UserStatus.Busy, online: true, is_mobile: true }])
    await userDataService.subscribeToContext('server-1', 'server', [FRIEND, STRANGER])
    expect(db.calls.find((c) => c.fn === 'get_presence' && c.args.p_profile_ids.includes(FRIEND))).toBeTruthy()
    expect(user(FRIEND)).toMatchObject({ isOnline: true, status: UserStatus.Busy, isMobile: true })
    expect(user(STRANGER)?.isOnline).toBe(false)
    expect(db.channels.map((c) => c.topic)).toContain('server-presence:server-1')
  })

  it('applies presence:update from the server topic and the user channel', async () => {
    await userDataService.subscribeToContext('server-1', 'server', [FRIEND, STRANGER])
    const server = db.channels.find((c) => c.topic === 'server-presence:server-1')!
    server.handlers.presence_event({ payload: { type: 'presence:update', user_id: FRIEND, online: true, status: UserStatus.Away, is_mobile: false } })
    expect(user(FRIEND)).toMatchObject({ isOnline: true, status: UserStatus.Away })
    userEvents.handlers['presence:update']({ type: 'presence:update', user_id: FRIEND, online: false, status: 0 })
    expect(user(FRIEND)?.isOnline).toBe(false)
  })

  it('applies profile:updated from the user channel to a cached DM partner; an uncached profile is not read', async () => {
    await userDataService.subscribeToContext('dm-conversations', 'dm', [FRIEND])
    expect(db.channels.map((c) => c.topic)).not.toContain('server-presence:server-1')
    const updated: string[] = []
    const listener = (e: Event) => updated.push((e as CustomEvent).detail.userId)
    userDataService.addEventListener('user-updated', listener)
    try {
      userEvents.handlers['profile:updated']({
        type: 'profile:updated', user_id: FRIEND, display_name: 'Friend renamed',
        avatar_url: 'https://cdn.test/friend.webp', custom_status: { text: 'lunch' },
      })
      await Promise.resolve()
      expect(user(FRIEND)).toMatchObject({ displayName: 'Friend renamed', avatarUrl: 'https://cdn.test/friend.webp' })
      expect(user(FRIEND)?.customStatus?.text).toBe('lunch')
      expect(updated).toContain(FRIEND)

      const uncached = 'dddddddd-0000-4000-8000-000000000004'
      userEvents.handlers['profile:updated']({ type: 'profile:updated', user_id: uncached, avatar_url: 'x' })
      await Promise.resolve()
      expect(user(uncached)).toBeNull()
      expect(updated).not.toContain(uncached)
    } finally {
      userDataService.removeEventListener('user-updated', listener)
    }
  })

  it('a manual Invisible goes to profiles.status as Online; an automatic change writes nothing there', async () => {
    db.calls.length = 0
    await userDataService.updateCurrentUserStatus(UserStatus.Invisible, true)
    expect(db.updates).toEqual([{ status: UserStatus.Online }])
    expect(db.calls).toContainEqual({ fn: 'presence_set_status', args: { p_status: UserStatus.Invisible } })

    db.updates.length = 0
    await userDataService.updateCurrentUserStatus(UserStatus.Away, false)
    expect(db.updates).toEqual([])
    await userDataService.updateCurrentUserStatus(UserStatus.Offline, false)
    expect(db.calls.at(-1)).toEqual({ fn: 'presence_offline', args: { p_device_id: 'tab-1' } })
  })
})

describe('server presence channel errors', () => {
  const REFUSAL = 'Unauthorized: You do not have permissions to read from this Channel topic: server-presence:server-1'
  const opened = () => db.channels.filter((c) => c.topic === 'server-presence:server-1')
  const fail = (message: string) => opened().at(-1)!.status!('CHANNEL_ERROR', new Error(message))

  it('stops on a refusal: a server the user is not a member of is not retried', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      fail(REFUSAL)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(opened()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('removes a refused channel, so realtime-js stops rejoining it, and ignores what it reports after', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      const refused = opened()[0]
      fail(REFUSAL)
      expect(refused.removed).toBe(true)

      refused.status!('CHANNEL_ERROR', new Error(REFUSAL))
      refused.status!('CHANNEL_ERROR', new Error('timeout'))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(opened()).toHaveLength(1)
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('refused'))).toHaveLength(1)
      expect(error).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      error.mockRestore()
      vi.useRealTimers()
    }
  })

  it('opens a refused channel again on another member token, not on the one it was refused on', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      fail(REFUSAL)
      handOut(tokens.current)
      await vi.advanceTimersByTimeAsync(0)
      expect(opened()).toHaveLength(1)

      handOut('member-2')
      await vi.advanceTimersByTimeAsync(0)
      expect(opened()).toHaveLength(2)
      expect(opened()[1].removed).toBe(false)

      db.calls.length = 0
      opened()[1].status!('SUBSCRIBED')
      await vi.advanceTimersByTimeAsync(0)
      expect(db.calls.some((c: any) => c.fn === 'get_presence')).toBe(true)

      // Left meanwhile: no context, nothing to open.
      fail(REFUSAL)
      await userDataService.unsubscribeFromContext('server-1')
      handOut('member-3')
      await vi.advanceTimersByTimeAsync(0)
      expect(opened()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the channel again when the user comes back to a refused server', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      expect(opened()).toHaveLength(1)

      fail(REFUSAL)
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      expect(opened()).toHaveLength(2)
      expect(opened()[1].removed).toBe(false)

      // The new channel is live: its errors are retried.
      fail('timeout')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(opened()).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps one retry pending: realtime-js's own rejoin errors neither push it out nor count", async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      fail('timeout')
      await vi.advanceTimersByTimeAsync(3_000)
      fail('timeout')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(opened()).toHaveLength(2)

      // Second app retry: 10 s, the first doubling.
      fail('timeout')
      await vi.advanceTimersByTimeAsync(9_999)
      expect(opened()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(opened()).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a rejoin by realtime-js cancels the pending retry, re-reads presence and starts the backoff over', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      fail('timeout')
      db.calls.length = 0
      opened()[0].status!('SUBSCRIBED')
      expect(db.calls.some((c) => c.fn === 'get_presence')).toBe(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(opened()).toHaveLength(1)

      fail('timeout')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(opened()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries any other error, 5 s doubling, and starts over once subscribed', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      fail('timeout')
      await vi.advanceTimersByTimeAsync(4_999)
      expect(opened()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(opened()).toHaveLength(2)
      fail('timeout')
      await vi.advanceTimersByTimeAsync(9_999)
      expect(opened()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(opened()).toHaveLength(3)
      opened().at(-1)!.status!('SUBSCRIBED')
      fail('timeout')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(opened()).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('server presence channel closed by the server', () => {
  const opened = () => db.channels.filter((c) => c.topic === 'server-presence:server-1')

  it('opens a new channel after the backoff and re-reads presence once it is back', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      opened()[0].status!('SUBSCRIBED')
      opened()[0].status!('CLOSED')
      await vi.advanceTimersByTimeAsync(4_999)
      expect(opened()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2_501)
      expect(opened()).toHaveLength(2)

      db.calls.length = 0
      opened()[1].status!('SUBSCRIBED')
      expect(db.calls.some((c) => c.fn === 'get_presence')).toBe(true)

      // The first channel's late callbacks are ignored.
      opened()[0].status!('CLOSED')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(opened()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries TIMED_OUT as it retries CHANNEL_ERROR', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      opened()[0].status!('TIMED_OUT')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(opened()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens nothing once the server is left', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      opened()[0].status!('CLOSED')
      await userDataService.unsubscribeFromContext('server-1')
      await vi.advanceTimersByTimeAsync(120_000)
      expect(opened()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the CLOSED its own unsubscribe reports as no server close', async () => {
    vi.useFakeTimers()
    try {
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      const ch = opened()[0]
      const unsubscribe = vi.fn(async () => { ch.status!('CLOSED'); return 'ok' })
      ;((userDataService as any).contexts.get('server-1').channel).unsubscribe = unsubscribe
      await userDataService.unsubscribeFromContext('server-1')
      expect(unsubscribe).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(opened()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('status expiry', () => {
  it('drops an expired status of any cached user and announces it, leaving live ones', () => {
    const users = (userDataService as any).users as Map<string, any>
    users.set(FRIEND, { ...(users.get(FRIEND) ?? { id: FRIEND }), customStatus: { text: 'OBS Studio', type: 'streaming', expiresAt: '2026-10-12T00:00:00.000Z' } })
    users.set(STRANGER, { ...(users.get(STRANGER) ?? { id: STRANGER }), customStatus: { text: 'lunch', expiresAt: '2026-10-12T01:00:00.000Z' } })
    const seen: string[] = []
    const onChange = (e: Event) => seen.push((e as CustomEvent).detail.userId)
    userDataService.addEventListener('custom-status-changed', onChange)

    userDataService.dropExpiredStatuses(Date.parse('2026-10-12T00:30:00.000Z'))

    userDataService.removeEventListener('custom-status-changed', onChange)
    expect(users.get(FRIEND).customStatus).toBeUndefined()
    expect(users.get(STRANGER).customStatus?.text).toBe('lunch')
    expect(seen).toEqual([FRIEND])
  })
})

describe('presence requests over time', () => {
  const MINUTE = 60_000
  const count = (fn: string) => db.calls.filter((c) => c.fn === fn).length
  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }

  async function startWithFakeTimers() {
    await userDataService.cleanup()
    vi.useFakeTimers()
    await userDataService.initialize(ME, 'me')
    db.calls.length = 0
  }

  it('a tab gone Offline sends presence_offline once, and again after it was back', async () => {
    try {
      await startWithFakeTimers()
      await userDataService.updateCurrentUserStatus(UserStatus.Offline, false)
      await vi.advanceTimersByTimeAsync(3 * MINUTE)
      expect(count('presence_offline')).toBe(1)
      expect(count('presence_heartbeat')).toBe(0)

      await userDataService.updateCurrentUserStatus(UserStatus.Online, false)
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(count('presence_heartbeat')).toBe(2)
      await userDataService.updateCurrentUserStatus(UserStatus.Offline, false)
      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      expect(count('presence_offline')).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('polls get_presence for profile and friends contexts while shown, never for servers or DMs', async () => {
    try {
      await startWithFakeTimers()
      await userDataService.subscribeToContext('server-1', 'server', [FRIEND])
      await userDataService.subscribeToContext('dm-1', 'dm', [FRIEND])
      db.calls.length = 0
      await vi.advanceTimersByTimeAsync(3 * MINUTE)
      expect(count('get_presence')).toBe(0)

      await userDataService.subscribeToContext('friends', 'friends', [STRANGER])
      db.calls.length = 0
      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      expect(db.calls.filter((c) => c.fn === 'get_presence').map((c) => c.args.p_profile_ids)).toEqual([[STRANGER], [STRANGER]])

      setVisibility('hidden')
      db.calls.length = 0
      await vi.advanceTimersByTimeAsync(3 * MINUTE)
      expect(count('get_presence')).toBe(0)
      expect(count('presence_heartbeat')).toBe(3)

      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(0)
      expect(count('get_presence')).toBe(1)
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
    }
  })
})

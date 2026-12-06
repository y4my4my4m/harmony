/**
 * ActivityPub.initialize orchestration: the block/mute snapshot and the two
 * follow reads start in one wave, subscriptions come after the snapshot, and
 * readiness still waits for all of them. Also the account-switch reset path.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const auth$ = vi.hoisted(() => ({ profileId: 'me' }))
const db = vi.hoisted(() => ({
  handlers: {} as Record<string, (query: { select: any[]; eqs: Array<[string, any]> }) => any>,
  following: vi.fn(),
  calls: [] as Array<{ table: string; select: any[]; eqs: Array<[string, any]> }>,
}))
const channel = vi.hoisted(() => ({ connect: vi.fn(), on: vi.fn(() => () => {}) }))

vi.mock('@/services/AuthContextService', () => ({
  authContextService: {
    getCurrentProfileId: async () => auth$.profileId,
    getCurrentContext: async () => ({
      isAuthenticated: true,
      authUser: { id: 'auth-me' },
      profileId: auth$.profileId,
    }),
  },
}))

vi.mock('@/services/userDataService', () => ({
  userDataService: { getCurrentUser: () => ({ id: auth$.profileId }) },
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ session: { user: { id: 'auth-me' } } }),
}))

vi.mock('@/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const query = { select: [] as any[], eqs: [] as Array<[string, any]> }
      const builder: any = {}
      builder.select = (...args: any[]) => { query.select = args; return builder }
      builder.eq = (column: string, value: any) => { query.eqs.push([column, value]); return builder }
      builder.then = (resolve: any, reject: any) => {
        db.calls.push({ table, ...query })
        return Promise.resolve(db.handlers[table]?.(query) ?? { data: [], error: null, count: 0 }).then(resolve, reject)
      }
      return builder
    },
  },
}))

vi.mock('@/services', () => ({
  services: { interactions: { getFollowingIds: (profileId: string) => db.following(profileId) } },
}))

vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: channel }))

import { useActivityPubStore } from '@/stores/useActivityPub'
import { authContextService } from '@/services/AuthContextService'

const ACTIONS = [
  'loadBlockingData',
  'loadFollowCounts',
  'loadFollowedUsers',
  'setupRealtimeSubscriptions',
] as const

type Action = typeof ACTIONS[number]

function gate() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

/** Every initialize step records its start/end and waits on its own gate. */
function arm(store: ReturnType<typeof useActivityPubStore>) {
  const events: string[] = []
  const gates = Object.fromEntries(ACTIONS.map((name) => [name, gate()])) as Record<Action, ReturnType<typeof gate>>
  for (const name of ACTIONS) {
    vi.spyOn(store, name).mockImplementation(async () => {
      events.push(`${name}:start`)
      await gates[name].promise
      events.push(`${name}:end`)
    })
  }
  return { events, gates }
}

function start(store: ReturnType<typeof useActivityPubStore>) {
  const calls = arm(store)
  const init = store.initialize()
  return { ...calls, init }
}

describe('useActivityPub initialize', () => {
  let store: ReturnType<typeof useActivityPubStore>

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    auth$.profileId = 'me'
    store = useActivityPubStore()
    store.resetUserRelationshipState()
  })

  it('starts the block/mute snapshot and both follow reads in one wave, then subscribes', async () => {
    const { events, gates, init } = start(store)
    await settle()

    expect(events).toEqual([
      'loadBlockingData:start',
      'loadFollowCounts:start',
      'loadFollowedUsers:start',
    ])
    expect(store.loadBlockingData).toHaveBeenCalledWith('me')

    gates.loadBlockingData.resolve()
    gates.loadFollowCounts.resolve()
    gates.loadFollowedUsers.resolve()
    await settle()

    // Subscriptions wait for the snapshot, so a live block event cannot be
    // overwritten by the snapshot's Set replacement.
    expect(events.slice(3)).toEqual([
      'loadBlockingData:end',
      'loadFollowCounts:end',
      'loadFollowedUsers:end',
      'setupRealtimeSubscriptions:start',
    ])

    gates.setupRealtimeSubscriptions.resolve()
    await init
  })

  it('uses the resolved profile id for the snapshot without a second context lookup', async () => {
    const blocked = vi.spyOn(store, 'loadBlockedUsers').mockResolvedValue()
    const muted = vi.spyOn(store, 'loadMutedUsers').mockResolvedValue()
    const lookup = vi.spyOn(authContextService, 'getCurrentProfileId')

    await store.loadBlockingData('me')

    expect(lookup).not.toHaveBeenCalled()
    expect(blocked).toHaveBeenCalledWith('me')
    expect(muted).toHaveBeenCalledWith('me')
  })

  it('does not resolve until the block/mute and follow reads have finished', async () => {
    const { gates, init } = start(store)
    await settle()

    let resolved = false
    void init.then(() => { resolved = true })

    gates.loadFollowCounts.resolve()
    gates.loadFollowedUsers.resolve()
    await settle()
    expect(resolved).toBe(false)

    gates.loadBlockingData.resolve()
    await settle()
    expect(resolved).toBe(false)

    gates.setupRealtimeSubscriptions.resolve()
    await init
    expect(resolved).toBe(true)
  })

  it('propagates a failed read, retries on the next call and then skips a loaded profile', async () => {
    vi.spyOn(store, 'loadBlockingData').mockResolvedValue()
    vi.spyOn(store, 'loadFollowedUsers').mockResolvedValue()
    vi.spyOn(store, 'setupRealtimeSubscriptions').mockResolvedValue()
    const counts = vi.spyOn(store, 'loadFollowCounts')
      .mockRejectedValueOnce(new Error('counts down'))
      .mockResolvedValue()

    await expect(store.initialize()).rejects.toThrow('counts down')

    await store.initialize()
    expect(counts).toHaveBeenCalledTimes(2)

    // Idempotent for the profile it just loaded.
    await store.initialize()
    expect(counts).toHaveBeenCalledTimes(2)
  })

  it('reloads every relationship read for a different account after the reset', async () => {
    const first = start(store)
    first.gates.loadBlockingData.resolve()
    first.gates.loadFollowCounts.resolve()
    first.gates.loadFollowedUsers.resolve()
    await settle()
    first.gates.setupRealtimeSubscriptions.resolve()
    await first.init

    store.resetUserRelationshipState()
    auth$.profileId = 'other'
    const second = start(store)
    await settle()

    expect(second.events.slice(0, 3)).toEqual([
      'loadBlockingData:start',
      'loadFollowCounts:start',
      'loadFollowedUsers:start',
    ])
    expect(store.loadBlockingData).toHaveBeenLastCalledWith('other')

    second.gates.loadBlockingData.resolve()
    second.gates.loadFollowCounts.resolve()
    second.gates.loadFollowedUsers.resolve()
    await settle()
    second.gates.setupRealtimeSubscriptions.resolve()
    await second.init
  })
})

describe('useActivityPub account switch with reads in flight', () => {
  let store: ReturnType<typeof useActivityPubStore>

  const profileOf = (query: { eqs: Array<[string, any]> }, column: string) =>
    query.eqs.find(([name]) => name === column)?.[1]

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    auth$.profileId = 'A'
    db.handlers = {}
    db.calls = []
    db.following.mockReset()
    channel.connect.mockReset()
    channel.on.mockReset().mockReturnValue(() => {})
    store = useActivityPubStore()
    store.resetUserRelationshipState()
  })

  it('drops the previous account\'s late relationship writes and init completion', async () => {
    const blocksA = deferred<any>()
    const mutesA = deferred<any>()
    const countsA = deferred<any>()
    const followsA = deferred<string[]>()

    db.handlers = {
      user_blocks: (query) => profileOf(query, 'blocker_id') === 'A'
        ? blocksA.promise
        : { data: [{ blocked_user_id: 'blocked-B' }], error: null },
      user_mutes: (query) => profileOf(query, 'muter_id') === 'A'
        ? mutesA.promise
        : { data: [{ muted_user_id: 'muted-B' }], error: null },
      follows: (query) => profileOf(query, 'following_id') === 'A'
        ? countsA.promise
        : { data: null, error: null, count: 2 },
    }
    db.following.mockImplementation(async (profileId: string) =>
      profileId === 'A' ? followsA.promise : ['follow-B'])

    const initA = store.initialize()
    await settle()

    // Account switch: the reset happens while A's reads are still pending.
    store.resetUserRelationshipState()
    auth$.profileId = 'B'
    await store.initialize()

    expect(store.blockedUsers.has('blocked-B')).toBe(true)
    expect(store.mutedUsers.has('muted-B')).toBe(true)
    expect(store.followedUsers.has('follow-B')).toBe(true)
    expect(store.followingCount).toBe(1)
    expect(store.followersCount).toBe(2)
    expect(channel.connect).toHaveBeenCalledExactlyOnceWith('B')

    // A's delayed rows answer after B is fully loaded.
    blocksA.resolve({ data: [{ blocked_user_id: 'blocked-A' }], error: null })
    mutesA.resolve({ data: [{ muted_user_id: 'muted-A' }], error: null })
    countsA.resolve({ data: null, error: null, count: 99 })
    followsA.resolve(['follow-A'])
    await initA

    expect([...store.blockedUsers]).toEqual(['blocked-B'])
    expect([...store.mutedUsers]).toEqual(['muted-B'])
    expect([...store.followedUsers]).toEqual(['follow-B'])
    expect(store.followingCount).toBe(1)
    expect(store.followersCount).toBe(2)
    expect(channel.connect).toHaveBeenCalledExactlyOnceWith('B')

    // B remains initialized: no second wave for the same account.
    const calls = db.calls.length
    await store.initialize()
    expect(db.calls).toHaveLength(calls)
  })

  it('an old init completion does not clear the next account\'s in-flight promise', async () => {
    const blocksA = deferred<any>()
    const mutesA = deferred<any>()
    const countsA = deferred<any>()
    const followsA = deferred<string[]>()
    const setupB = deferred<void>()

    db.handlers = {
      user_blocks: (query) => profileOf(query, 'blocker_id') === 'A'
        ? blocksA.promise
        : { data: [{ blocked_user_id: 'blocked-B' }], error: null },
      user_mutes: (query) => profileOf(query, 'muter_id') === 'A'
        ? mutesA.promise
        : { data: [{ muted_user_id: 'muted-B' }], error: null },
      follows: (query) => profileOf(query, 'following_id') === 'A'
        ? countsA.promise
        : { data: null, error: null, count: 2 },
    }
    db.following.mockImplementation(async (profileId: string) =>
      profileId === 'A' ? followsA.promise : ['follow-B'])

    const initA = store.initialize()
    await settle()

    store.resetUserRelationshipState()
    auth$.profileId = 'B'
    const setup = vi.spyOn(store, 'setupRealtimeSubscriptions').mockImplementationOnce(async () => {
      await setupB.promise
    })
    const initB = store.initialize()
    await settle()
    expect(setup).toHaveBeenCalledWith('B')

    blocksA.resolve({ data: [{ blocked_user_id: 'blocked-A' }], error: null })
    mutesA.resolve({ data: [{ muted_user_id: 'muted-A' }], error: null })
    countsA.resolve({ data: null, error: null, count: 99 })
    followsA.resolve(['follow-A'])
    await initA

    // The old finally must leave B's promise in place: a new initialize joins it
    // instead of starting another wave.
    const calls = db.calls.length
    const next = store.initialize()
    await settle()
    expect(db.calls).toHaveLength(calls)
    expect(setup).toHaveBeenCalledTimes(1)

    setupB.resolve()
    await Promise.all([initB, next])
    expect([...store.blockedUsers]).toEqual(['blocked-B'])
    expect([...store.followedUsers]).toEqual(['follow-B'])
    expect(store.followersCount).toBe(2)
  })

  it('does not subscribe an account reset while its setup is resolving', async () => {
    const profile = deferred<string>()
    const original = authContextService.getCurrentProfileId
    authContextService.getCurrentProfileId = (() => profile.promise) as typeof original
    try {
      const setup = store.setupRealtimeSubscriptions()
      store.resetUserRelationshipState()
      profile.resolve('A')
      await setup
    } finally {
      authContextService.getCurrentProfileId = original
    }

    expect(channel.connect).not.toHaveBeenCalled()
  })
})

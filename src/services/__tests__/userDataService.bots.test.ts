import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Bots as message authors live in the user cache: ensureBotsLoaded batches them with profile loads
// into one get_bot_authors call, getUser reads them with isBot set, and nothing that lists people
// (getAllUsers, getOnlineUsers, findUserIdByUsername) returns one. A bot the reader may not see is
// not asked again for the cache TTL; a failed read is asked again after 30 s. An instance without
// bot-authors is read through the bots table, then get_bot_profile. A read in flight at sign-out
// leaves nothing in the next account's cache.

const ids = vi.hoisted(() => ({
  person: 'aaaaaaaa-0000-4000-8000-0000000000a1',
  ody: 'b0000000-0000-4000-8000-0000000000b1',
  helper: 'b0000000-0000-4000-8000-0000000000b2',
  hidden: 'b0000000-0000-4000-8000-0000000000b3',
}))

const db = vi.hoisted(() => ({
  bots: {} as Record<string, { id: string; username: string; display_name: string | null; avatar_url: string | null }>,
  authorCalls: [] as string[][],
  profileCalls: [] as string[],
  profileReads: 0,
  fail: false,
  capability: true,
  // A get_bot_authors call waits on this when set.
  gate: null as Promise<void> | null,
  // A profiles read waits on this when set.
  profileGate: null as Promise<void> | null,
  // Ids of the bots table rows the caller reads; the rest of db.bots only get_bot_profile answers.
  tableBots: new Set<string>(),
  // get_bot_profile answers active bots only.
  inactive: new Set<string>(),
  tableReads: [] as string[][],
}))

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: (name: string) => name !== 'bot-authors' || db.capability }))

vi.mock('@/supabase', () => {
  const profiles = () => {
    let wanted: string[] = []
    const q: any = {
      select: () => q, eq: () => q, order: () => q, limit: () => q,
      in: (_c: string, list: string[]) => { wanted = list; return q },
      then: (resolve: any) => {
        db.profileReads++
        const rows = wanted.filter((id) => id === ids.person)
          .map((id) => ({ id, username: 'alice', display_name: 'Alice', is_local: true }))
        const answer = { data: rows, error: null }
        return db.profileGate ? db.profileGate.then(() => resolve(answer)) : resolve(answer)
      },
    }
    return q
  }
  const bots = () => {
    let wanted: string[] = []
    const q: any = {
      select: () => q,
      in: (_c: string, list: string[]) => { wanted = list; return q },
      then: (resolve: any) => {
        db.tableReads.push(wanted)
        const rows = wanted.filter((id) => db.tableBots.has(id) && db.bots[id]).map((id) => db.bots[id])
        return resolve({ data: rows, error: null })
      },
    }
    return q
  }
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'get_bot_authors') {
      const list = args.p_bot_ids as string[]
      db.authorCalls.push(list)
      if (db.gate) await db.gate
      if (db.fail) return { data: null, error: { message: 'Failed to fetch' } }
      return { data: list.filter((id) => db.bots[id]).map((id) => db.bots[id]), error: null }
    }
    if (name === 'get_bot_profile') {
      const id = args.p_bot_id as string
      db.profileCalls.push(id)
      return { data: db.inactive.has(id) ? null : db.bots[id] ?? null, error: null }
    }
    return { data: null, error: null }
  })
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      from: (table: string) => (table === 'bots' ? bots() : profiles()),
      rpc,
      channel: () => ({ on: () => ({}), subscribe: () => ({}) }),
      removeChannel: vi.fn(async () => 'ok'),
      auth: {
        getSession: async () => ({ data: { session: null } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    },
  }
})
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/RealtimeApiService', () => ({
  realtimeApiService: { startHeartbeat: vi.fn(), updateStatus: vi.fn(), goOffline: vi.fn(async () => {}), cleanup: vi.fn() },
}))
vi.mock('@/services/ActivityTracker', () => ({
  activityTracker: Object.assign(new EventTarget(), { startTracking: () => {}, stopTracking: () => {} }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { userDataService } from '@/services/userDataService'

beforeEach(async () => {
  await userDataService.cleanup()
  db.bots = {
    [ids.ody]: { id: ids.ody, username: 'ody', display_name: 'Ody', avatar_url: 'https://cdn.test/ody.png' },
    [ids.helper]: { id: ids.helper, username: 'helper', display_name: null, avatar_url: null },
  }
  db.authorCalls = []
  db.profileCalls = []
  db.profileReads = 0
  db.fail = false
  db.capability = true
  db.gate = null
  db.profileGate = null
  db.tableBots = new Set()
  db.inactive = new Set()
  db.tableReads = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('bots in the user cache', () => {
  it('loads bots and profiles asked in one tick with one call each', async () => {
    await Promise.all([
      userDataService.ensureBotsLoaded([ids.ody]),
      userDataService.ensureBotsLoaded([ids.helper]),
      userDataService.ensureUsersLoaded([ids.person]),
    ])

    expect(db.authorCalls).toEqual([[ids.ody, ids.helper]])
    expect(db.profileReads).toBe(1)
    expect(userDataService.getUser(ids.ody)).toMatchObject({
      id: ids.ody, username: 'ody', displayName: 'Ody', avatarUrl: 'https://cdn.test/ody.png', isBot: true,
    })
    expect(userDataService.getUser(ids.helper)).toMatchObject({ displayName: 'helper', avatarUrl: undefined, isBot: true })
    expect(userDataService.getUser(ids.person)?.isBot).toBeUndefined()
  })

  it('waits on a read in flight instead of asking again', async () => {
    let open!: () => void
    db.gate = new Promise<void>((resolve) => { open = resolve })
    const first = userDataService.ensureBotsLoaded([ids.ody])
    await vi.waitFor(() => expect(db.authorCalls).toHaveLength(1))
    const second = userDataService.ensureBotsLoaded([ids.ody, ids.helper])
    const third = userDataService.ensureBotsLoaded([ids.ody])
    open()
    await Promise.all([first, second, third])
    expect(db.authorCalls).toEqual([[ids.ody], [ids.helper]])
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody')
  })

  it('answers a fresh bot from the cache', async () => {
    await userDataService.ensureBotsLoaded([ids.ody])
    await userDataService.ensureBotsLoaded([ids.ody])
    await userDataService.fetchUserProfile(ids.ody)
    expect(db.authorCalls).toHaveLength(1)
    expect(db.profileReads).toBe(0)
  })

  it('reads a stale bot again after the cache TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await userDataService.ensureBotsLoaded([ids.ody])
    db.bots[ids.ody] = { ...db.bots[ids.ody], display_name: 'Ody 2' }
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(db.authorCalls).toHaveLength(2)
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody 2')
  })

  it('does not ask again for a bot the reader may not see until the cache TTL passes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await userDataService.ensureBotsLoaded([ids.hidden])
    await userDataService.ensureBotsLoaded([ids.hidden])
    expect(db.authorCalls).toEqual([[ids.hidden]])
    expect(userDataService.getUser(ids.hidden)).toBeNull()

    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    await userDataService.ensureBotsLoaded([ids.hidden])
    expect(db.authorCalls).toHaveLength(2)
  })

  it('asks again for a bot whose read failed after 30 s and not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    db.fail = true
    await userDataService.ensureBotsLoaded([ids.ody])
    db.fail = false
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(db.authorCalls).toHaveLength(1)

    vi.setSystemTime(Date.now() + 30_001)
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(db.authorCalls).toHaveLength(2)
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody')
  })

  it('reads each bot through get_bot_profile on an instance without bot-authors', async () => {
    db.capability = false
    await userDataService.ensureBotsLoaded([ids.ody, ids.helper])
    expect(db.authorCalls).toEqual([])
    expect(db.profileCalls.sort()).toEqual([ids.ody, ids.helper].sort())
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody')
  })

  it('reads the bots table first on an instance without bot-authors, as the 1.9.9 client did', async () => {
    db.capability = false
    // Ody is the reader's own deactivated bot: the table shows it, get_bot_profile does not.
    db.tableBots = new Set([ids.ody])
    db.inactive = new Set([ids.ody])
    await userDataService.ensureBotsLoaded([ids.ody, ids.helper])
    expect(db.tableReads).toEqual([[ids.ody, ids.helper]])
    expect(db.profileCalls).toEqual([ids.helper])
    expect(userDataService.getUser(ids.ody)).toMatchObject({ displayName: 'Ody', isBot: true })
    expect(userDataService.getUser(ids.helper)).toMatchObject({ displayName: 'helper', isBot: true })
  })

  it('tells how long until a bot without a row is asked again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    db.fail = true
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(userDataService.botRetryDelay(ids.ody)).toBe(30_000)
    vi.setSystemTime(Date.now() + 30_001)
    expect(userDataService.botRetryDelay(ids.ody)).toBe(0)
    db.fail = false
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(userDataService.botRetryDelay(ids.ody)).toBe(0)
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody')
  })

  it('drops a bot read that was in flight when the account signed out', async () => {
    let open!: () => void
    db.gate = new Promise<void>((resolve) => { open = resolve })
    db.fail = true
    const first = userDataService.ensureBotsLoaded([ids.ody, ids.hidden])
    await vi.waitFor(() => expect(db.authorCalls).toHaveLength(1))
    await userDataService.cleanup()
    open()
    await first
    expect(userDataService.getUser(ids.ody)).toBeNull()
    expect(userDataService.botRetryDelay(ids.ody)).toBe(0)

    db.gate = null
    db.fail = false
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(db.authorCalls).toEqual([[ids.ody, ids.hidden], [ids.ody]])
    expect(userDataService.getUser(ids.ody)?.displayName).toBe('Ody')
  })

  it('drops a profile read that was in flight when the account signed out', async () => {
    let open!: () => void
    db.profileGate = new Promise<void>((resolve) => { open = resolve })
    const refreshed = vi.fn()
    userDataService.addEventListener('data-refreshed', refreshed)
    const first = userDataService.ensureUsersLoaded([ids.person])
    await vi.waitFor(() => expect(db.profileReads).toBe(1))
    await userDataService.cleanup()
    open()
    await first
    userDataService.removeEventListener('data-refreshed', refreshed)
    expect(userDataService.getUser(ids.person)).toBeNull()
    expect(refreshed).not.toHaveBeenCalled()

    db.profileGate = null
    await userDataService.ensureUsersLoaded([ids.person])
    expect(db.profileReads).toBe(2)
    expect(userDataService.getUser(ids.person)?.displayName).toBe('Alice')
  })

  it('keeps bots out of the lists of people', async () => {
    await userDataService.ensureBotsLoaded([ids.ody])
    await userDataService.ensureUsersLoaded([ids.person])
    expect(userDataService.getAllUsers().map((u) => u.id)).toEqual([ids.person])
    expect(userDataService.getOnlineUsers().some((u) => u.id === ids.ody)).toBe(false)
    expect(userDataService.findUserIdByUsername('ody')).toBeNull()
    expect(userDataService.findUserIdByUsername('alice')).toBe(ids.person)
  })

  it('caches primed bots without a request, and takes a saved name at once', async () => {
    userDataService.primeBots([db.bots[ids.ody]])
    await userDataService.ensureBotsLoaded([ids.ody])
    expect(db.authorCalls).toEqual([])

    const refreshed = vi.fn()
    userDataService.addEventListener('data-refreshed', refreshed)
    userDataService.applyBotUpdate({ id: ids.ody, display_name: 'Ody :fire:', avatar_url: null })
    userDataService.removeEventListener('data-refreshed', refreshed)
    expect(refreshed).toHaveBeenCalledTimes(1)
    expect(userDataService.getUser(ids.ody)).toMatchObject({ displayName: 'Ody :fire:', avatarUrl: undefined, isBot: true })
  })

  it('forgets which bots it read when the account signs out', async () => {
    await userDataService.ensureBotsLoaded([ids.hidden])
    await userDataService.cleanup()
    await userDataService.ensureBotsLoaded([ids.hidden])
    expect(db.authorCalls).toHaveLength(2)
  })
})

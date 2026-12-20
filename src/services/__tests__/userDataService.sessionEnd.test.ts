import { describe, it, expect, vi, beforeEach } from 'vitest'

// Reads begun for an account that has signed out since write nothing into the cache the next
// account reads: members the directory answered, bots another read answered, presence rows.

const db = vi.hoisted(() => ({ profileRequests: [] as string[][], rpc: [] as string[], hold: false, held: [] as Array<() => void> }))

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))
vi.mock('@/supabase', () => {
  const profiles = () => {
    let ids: string[] = []
    const q: any = {
      select: () => q,
      eq: () => q,
      order: () => q,
      limit: () => q,
      in: (_column: string, values: string[]) => { ids = values; return q },
      then: (resolve: any) => {
        db.profileRequests.push(ids)
        return resolve({ data: ids.map(id => ({ id, username: `user-${id.slice(-4)}`, is_local: true })), error: null })
      },
    }
    return q
  }
  const channel = () => {
    const c: any = { on: () => c, subscribe: () => c, unsubscribe: async () => 'ok' }
    return c
  }
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      from: profiles,
      rpc: vi.fn((name: string, args: { p_profile_ids?: string[] }) => {
        db.rpc.push(name)
        const rows = (args?.p_profile_ids ?? []).map(id => ({ profile_id: id, online: true, status: 1, is_mobile: false }))
        const answer = { data: rows, error: null }
        if (!db.hold) return Promise.resolve(answer)
        return new Promise((resolve) => db.held.push(() => resolve(answer)))
      }),
      channel,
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
import type { DirectoryMember } from '@/services/memberDirectoryService'

const uuid = (n: number, kind = 'a') => `${kind.repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`
const member = (n: number): DirectoryMember => ({
  id: uuid(n), username: `member${n}`, display_name: `Member ${n}`, is_local: true,
  online: false, presence_status: 0, is_mobile: false, role_ids: [],
})

beforeEach(async () => {
  await userDataService.cleanup()
  db.hold = false
  db.held.length = 0
})

describe('reads that outlive the session', () => {
  it('members read before sign-out are not cached after it', async () => {
    const session = userDataService.currentSession()
    await userDataService.cleanup()
    await userDataService.primeMembers([member(1)], session)
    expect(userDataService.getUser(uuid(1))).toBeNull()
  })

  it('members read in this session are cached', async () => {
    await userDataService.primeMembers([member(1)], userDataService.currentSession())
    expect(userDataService.getUser(uuid(1))?.username).toBe('member1')
  })

  it('bots read before sign-out are not cached after it', async () => {
    const session = userDataService.currentSession()
    await userDataService.cleanup()
    userDataService.primeBots([{ id: uuid(2, 'b'), username: 'helper', display_name: 'Helper', avatar_url: null }], session)
    expect(userDataService.getUser(uuid(2, 'b'))).toBeNull()
  })

  it('presence read before sign-out is not applied after it', async () => {
    await userDataService.primeMembers([member(3)])
    db.hold = true
    const reading = userDataService.fetchPresence([uuid(3)])
    await vi.waitFor(() => expect(db.held).toHaveLength(1))
    await userDataService.cleanup()
    await userDataService.primeMembers([member(3)])
    db.held.splice(0).forEach(answer => answer())
    await reading
    expect(userDataService.getUser(uuid(3))?.isOnline).toBe(false)
  })
})

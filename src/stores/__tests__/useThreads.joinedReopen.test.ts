/**
 * A reply reopens an archived thread of a restricted channel; its thread:update carries ids only.
 * The sidebar reads unarchived threads only, so no list here holds the thread when the viewer is a
 * member of it. The viewer reads its memberships in the channel once, at the first such update, and
 * reads the threads it is a member of as it reads held ones: the first event at once, the events
 * after it within RESTRICTED_READ_DELAY once at the window's end. Threads it is not a member of cost
 * nothing after the membership read.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  service: { getThreadRow: vi.fn(), isThreadMember: vi.fn(), getChannelThreads: vi.fn() },
  memberships: [] as Array<{ thread_id: string; channel_id: string; user_id: string }>,
  membershipReads: [] as Array<Array<[string, unknown[]]>>,
  fail: 0,
}))

vi.mock('@/services/ThreadService', () => ({ threadService: h.service }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const calls: Array<[string, unknown[]]> = []
      if (table === 'thread_members') h.membershipReads.push(calls)
      const chain: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (resolve: any, reject: any) => {
              if (h.fail > 0) {
                h.fail--
                return Promise.resolve({ data: null, error: { message: 'offline' } }).then(resolve, reject)
              }
              const eq = Object.fromEntries(calls.filter(([n]) => n === 'eq').map(([, a]) => a)) as Record<string, unknown>
              const data = h.memberships
                .filter((m) => m.user_id === eq.user_id && m.channel_id === eq['threads.channel_id'])
                .map((m) => ({ thread_id: m.thread_id, threads: { channel_id: m.channel_id } }))
              return Promise.resolve({ data, error: null }).then(resolve, reject)
            }
          }
          return (...args: unknown[]) => { calls.push([prop, args]); return chain }
        },
      })
      return chain
    },
  },
}))

import { useThreadsStore, RESTRICTED_READ_DELAY } from '@/stores/useThreads'

// Membership reads are kept per channel for the session: each test has its own channel.
let channel = ''
let channels = 0

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id, channel_id: channel, parent_message_id: `p-${id}`, name: id, created_by: 'someone',
  created_at: '2026-09-01T00:00:00Z', archived: false, locked: false, auto_archive_duration: 1440,
  message_count: 1, member_count: 2, ...extra,
})
const update = (id: string) => ({ type: 'thread:update', restricted: true, new: { id, channel_id: channel } })
const canView = () => true
const threadReads = (id: string) => h.service.getThreadRow.mock.calls.filter(([read]) => read === id).length

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  for (const fn of Object.values(h.service)) fn.mockReset()
  h.service.getThreadRow.mockImplementation(async (id: string) => thread(id, { message_count: 2 }))
  channel = `private-${++channels}`
  h.memberships = [
    { thread_id: 'mine', channel_id: channel, user_id: 'me' },
    { thread_id: 'theirs', channel_id: channel, user_id: 'someone' },
  ]
  h.membershipReads.length = 0
  h.fail = 0
})
afterEach(async () => {
  // Windows and membership reads are module state: each closes before the next test.
  await vi.runAllTimersAsync()
  vi.useRealTimers()
})

describe('restricted update of a thread no list holds', () => {
  it('a thread this account is a member of is read at once and listed as joined', async () => {
    const store = useThreadsStore()
    await store.applyBroadcast(update('mine'), canView)

    expect(h.membershipReads).toHaveLength(1)
    expect(h.membershipReads[0]).toContainEqual(['eq', ['user_id', 'me']])
    expect(h.membershipReads[0]).toContainEqual(['eq', ['threads.channel_id', channel]])
    expect(threadReads('mine')).toBe(1)
    expect(store.byId.mine.archived).toBe(false)
    expect(store.byId.mine.is_member).toBe(true)
    expect(h.service.isThreadMember).not.toHaveBeenCalled()
  })

  it('a thread of another member costs the channel\'s one membership read, then nothing', async () => {
    const store = useThreadsStore()
    await store.applyBroadcast(update('theirs'), canView)
    await store.applyBroadcast(update('theirs'), canView)

    expect(h.membershipReads).toHaveLength(1)
    expect(threadReads('theirs')).toBe(0)
    expect(store.byId.theirs).toBeUndefined()
  })

  it('ten updates in one second make one membership read and two thread reads', async () => {
    const store = useThreadsStore()
    const pending: Promise<void>[] = []
    for (let i = 0; i < 10; i++) {
      pending.push(store.applyBroadcast(update('mine'), canView))
      await vi.advanceTimersByTimeAsync(100)
    }
    await Promise.all(pending)
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY * 2)

    expect(h.membershipReads).toHaveLength(1)
    expect(threadReads('mine')).toBe(2)
  })

  it('updates arriving during the membership read join one window', async () => {
    const store = useThreadsStore()
    const first = store.applyBroadcast(update('mine'), canView)
    const second = store.applyBroadcast(update('mine'), canView)
    await Promise.all([first, second])
    expect(threadReads('mine')).toBe(1)
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)

    expect(h.membershipReads).toHaveLength(1)
    expect(threadReads('mine')).toBe(2)
  })

  it('a failed membership read is made again at the next update', async () => {
    const store = useThreadsStore()
    h.fail = 1
    await store.applyBroadcast(update('mine'), canView)
    expect(threadReads('mine')).toBe(0)

    await store.applyBroadcast(update('mine'), canView)
    expect(h.membershipReads).toHaveLength(2)
    expect(threadReads('mine')).toBe(1)
    expect(store.byId.mine.is_member).toBe(true)
  })

  it('a thread left since the membership read is not listed as joined again', async () => {
    const store = useThreadsStore()
    await store.applyBroadcast(update('theirs'), canView)
    expect(h.membershipReads).toHaveLength(1)
    // A leave patches is_member false (ThreadService.markMembership).
    store.patch('mine', { is_member: false, left: true })

    await store.applyBroadcast(update('mine'), canView)
    expect(threadReads('mine')).toBe(0)
    expect(store.byId.mine).toBeUndefined()
  })
})

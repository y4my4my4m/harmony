/**
 * The memberships read for a restricted thread:update last for the session of one account. Signing
 * out and another account taking the tab clear the message caches (useChat.clearAllCaches, from
 * the auth store's account cleanup), and the membership reads with them: the next update reads
 * again, for the account then signed in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  profileId: 'alice' as string | undefined,
  service: { getThreadRow: vi.fn(), isThreadMember: vi.fn(), getChannelThreads: vi.fn() },
  memberships: [] as Array<{ thread_id: string; channel_id: string; user_id: string }>,
  reads: [] as string[],
}))

vi.mock('@/services/ThreadService', () => ({ threadService: h.service }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: h.profileId }) }))
vi.mock('@/services', () => ({ services: { messages: {} } }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ channels: [], servers: [], _structureCacheByServer: {} }) }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/supabase', () => ({
  supabase: {
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }) },
    from: () => {
      const eq: Record<string, unknown> = {}
      const chain: any = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          eq[column] = value
          if (!('threads.channel_id' in eq)) return chain
          h.reads.push(String(eq.user_id))
          const data = h.memberships
            .filter((m) => m.user_id === eq.user_id && m.channel_id === eq['threads.channel_id'])
            .map((m) => ({ thread_id: m.thread_id, threads: { channel_id: m.channel_id } }))
          return Promise.resolve({ data, error: null })
        },
      }
      return chain
    },
  },
}))

import { useThreadsStore } from '@/stores/useThreads'
import { useChatStore } from '@/stores/useChat'
import { forgetJoinedThread, isJoinedThread } from '@/stores/shared/joinedThreads'

const update = (id: string) => ({ type: 'thread:update', restricted: true, new: { id, channel_id: 'staff' } })
const canView = () => true
const row = (id: string) => ({
  id, channel_id: 'staff', parent_message_id: `p-${id}`, name: id, created_by: 'someone',
  created_at: '2026-09-01T00:00:00Z', archived: false, locked: false, auto_archive_duration: 1440,
  message_count: 2, member_count: 2,
})

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  useChatStore().clearAllCaches()
  h.profileId = 'alice'
  h.reads.length = 0
  for (const fn of Object.values(h.service)) fn.mockReset()
  h.service.getThreadRow.mockImplementation(async (id: string) => row(id))
  h.memberships = [
    { thread_id: 'rota', channel_id: 'staff', user_id: 'alice' },
    { thread_id: 'budget', channel_id: 'staff', user_id: 'bob' },
  ]
})
afterEach(async () => {
  await vi.runAllTimersAsync()
  vi.useRealTimers()
})

describe('membership reads across accounts', () => {
  it('signing out clears them: the next update reads again', async () => {
    const threads = useThreadsStore()
    await threads.applyBroadcast(update('budget'), canView)
    await threads.applyBroadcast(update('budget'), canView)
    expect(h.reads).toEqual(['alice'])

    useChatStore().clearAllCaches()
    await threads.applyBroadcast(update('budget'), canView)
    expect(h.reads).toEqual(['alice', 'alice'])
  })

  it('another account taking the tab reads its own memberships, not the first one\'s', async () => {
    const threads = useThreadsStore()
    await threads.applyBroadcast(update('budget'), canView)
    expect(h.service.getThreadRow).not.toHaveBeenCalled()

    useChatStore().clearAllCaches()
    setActivePinia(createPinia())
    h.profileId = 'bob'
    await useThreadsStore().applyBroadcast(update('budget'), canView)

    expect(h.reads).toEqual(['alice', 'bob'])
    expect(h.service.getThreadRow).toHaveBeenCalledTimes(1)
    expect(useThreadsStore().byId.budget.is_member).toBe(true)
  })

  it('a thread left is no longer counted as joined', async () => {
    expect(await isJoinedThread('alice', 'staff', 'rota')).toBe(true)
    forgetJoinedThread('rota')
    expect(await isJoinedThread('alice', 'staff', 'rota')).toBe(false)
    expect(h.reads).toEqual(['alice'])
  })
})

/**
 * A stub thread (federation_status 'stub') enters no thread list from a server-structure event,
 * open or restricted; the update that settles it adds it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({ getThreadRow: vi.fn(), isThreadMember: vi.fn(async () => false) }))
vi.mock('@/services/ThreadService', () => ({ threadService: service }))

import { useThreadsStore, RESTRICTED_READ_DELAY } from '@/stores/useThreads'

const thread = (id: string, status: string | null) => ({
  id, channel_id: 'c1', parent_message_id: `p-${id}`, name: id, created_by: 'someone',
  created_at: '2026-09-01T00:00:00Z', archived: false, locked: false, auto_archive_duration: 1440,
  message_count: 1, member_count: 1, federation_status: status,
})

beforeEach(() => {
  setActivePinia(createPinia())
  service.getThreadRow.mockReset()
})
afterEach(() => { vi.useRealTimers() })

describe('stub threads from server-structure events', () => {
  it('an open channel\'s stub stays out until the update that settles it', async () => {
    const store = useThreadsStore()
    await store.applyBroadcast({ type: 'thread:insert', new: thread('t1', 'stub') as never })
    await store.applyBroadcast({ type: 'thread:update', new: thread('t1', 'stub') as never })
    expect(store.byId.t1).toBeUndefined()
    await store.applyBroadcast({ type: 'thread:update', new: thread('t1', 'synced') as never })
    expect(store.byId.t1?.federation_status).toBe('synced')
  })

  it('a restricted channel\'s stub, read back, stays out', async () => {
    vi.useFakeTimers()
    const store = useThreadsStore()
    service.getThreadRow.mockResolvedValueOnce(thread('t2', 'stub'))
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't2', channel_id: 'c1' } })
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)
    expect(store.byId.t2).toBeUndefined()
    service.getThreadRow.mockResolvedValueOnce(thread('t2', null))
    await store.applyBroadcast({ type: 'thread:update', restricted: true, new: { id: 't2', channel_id: 'c1' } })
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)
    expect(store.byId.t2?.id).toBe('t2')
  })
})

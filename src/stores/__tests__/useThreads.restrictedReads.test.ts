/**
 * A reply in a restricted channel sends its thread one restricted thread:update, with ids only,
 * to every online member of the server. A viewer reads the row for a thread it holds, or of a
 * channel whose threads a list of it holds: a reply can reopen a thread no read holds. A thread's
 * first event reads at once; the events after it within RESTRICTED_READ_DELAY make one read at
 * the window's end. An insert is read in a channel the viewer can view: no entry holds a thread
 * before it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({
  getThreadRow: vi.fn(),
  isThreadMember: vi.fn(),
  getChannelThreads: vi.fn(),
}))

vi.mock('@/services/ThreadService', () => ({ threadService: service }))

import { useThreadsStore, RESTRICTED_READ_DELAY } from '@/stores/useThreads'

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id, channel_id: 'private', parent_message_id: `p-${id}`, name: id, created_by: 'someone',
  created_at: '2026-09-01T00:00:00Z', archived: false, locked: false, auto_archive_duration: 1440,
  message_count: 0, member_count: 1, ...extra,
})
const update = (id: string, channelId = 'private') => ({ type: 'thread:update', restricted: true, new: { id, channel_id: channelId } })
const canView = () => true

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  service.getThreadRow.mockReset()
  service.isThreadMember.mockReset()
  service.getChannelThreads.mockReset()
})
afterEach(async () => {
  // Windows are module state: each closes before the next test.
  await vi.runAllTimersAsync()
  vi.useRealTimers()
})

/** Ten updates over one second, then past the window. */
async function tenUpdatesInOneSecond(store: ReturnType<typeof useThreadsStore>, id: string, channelId = 'private') {
  for (let i = 0; i < 10; i++) {
    await store.applyBroadcast(update(id, channelId), canView)
    await vi.advanceTimersByTimeAsync(100)
  }
  await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)
}

describe('restricted thread updates', () => {
  it('ten in one second for a held thread make two reads: one at once, one with the last state', async () => {
    const store = useThreadsStore()
    store.upsert({ ...thread('t1', { message_count: 1 }), is_member: true })
    service.getThreadRow.mockResolvedValueOnce(thread('t1', { message_count: 2 }))
    service.getThreadRow.mockResolvedValueOnce(thread('t1', { message_count: 11 }))

    await store.applyBroadcast(update('t1'), canView)
    expect(service.getThreadRow).toHaveBeenCalledTimes(1)
    expect(store.byId.t1.message_count).toBe(2)
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(100)
      await store.applyBroadcast(update('t1'), canView)
    }
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY * 2)

    expect(service.getThreadRow).toHaveBeenCalledTimes(2)
    expect(store.byId.t1.message_count).toBe(11)
  })

  it('an update of a thread no list here holds, in a channel no list here shows, makes no read', async () => {
    const store = useThreadsStore()
    store.upsert(thread('other', { channel_id: 'elsewhere' }))
    await tenUpdatesInOneSecond(store, 't1')
    expect(service.getThreadRow).not.toHaveBeenCalled()
    expect(store.byId.t1).toBeUndefined()
  })

  it('a reply reopening a thread no read holds is read at once where a list shows its channel', async () => {
    const store = useThreadsStore()
    service.getChannelThreads.mockResolvedValueOnce([])
    await store.loadChannelThreads('private')
    service.getThreadRow.mockResolvedValueOnce(thread('t1'))
    service.isThreadMember.mockResolvedValueOnce(true)

    await store.applyBroadcast(update('t1'), canView)

    expect(service.getThreadRow).toHaveBeenCalledTimes(1)
    expect(store.byId.t1.archived).toBe(false)
    expect(store.byId.t1.is_member).toBe(true)
  })

  it('a list holding another thread of the channel shows it too', async () => {
    const store = useThreadsStore()
    store.upsert({ ...thread('sibling'), is_member: true })
    service.getThreadRow.mockResolvedValueOnce(thread('t1'))
    await store.applyBroadcast(update('t1'), canView)
    expect(service.getThreadRow.mock.calls).toEqual([['t1']])
    expect(store.byId.t1?.id).toBe('t1')
  })

  it('an update during the read makes one more read at the window\'s end', async () => {
    const store = useThreadsStore()
    store.upsert({ ...thread('t1'), is_member: true })
    let answer: (row: unknown) => void = () => {}
    service.getThreadRow.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    service.getThreadRow.mockResolvedValueOnce(thread('t1', { message_count: 3 }))

    const first = store.applyBroadcast(update('t1'), canView)
    await store.applyBroadcast(update('t1'), canView)
    answer(thread('t1', { message_count: 2 }))
    await first
    expect(store.byId.t1.message_count).toBe(2)
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)

    expect(service.getThreadRow).toHaveBeenCalledTimes(2)
    expect(store.byId.t1.message_count).toBe(3)
  })

  it('a delete drops the window\'s read and what a running read returns', async () => {
    const store = useThreadsStore()
    store.upsert(thread('t1'))
    service.getThreadRow.mockResolvedValueOnce(thread('t1'))
    await store.applyBroadcast(update('t1'), canView)
    await store.applyBroadcast(update('t1'), canView)
    await store.applyBroadcast({ type: 'thread:delete', old: { id: 't1' } } as never)
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY)
    expect(service.getThreadRow).toHaveBeenCalledTimes(1)
    expect(store.byId.t1).toBeUndefined()

    store.upsert(thread('t2'))
    let answer: (row: unknown) => void = () => {}
    service.getThreadRow.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const running = store.applyBroadcast(update('t2'), canView)
    await store.applyBroadcast({ type: 'thread:delete', old: { id: 't2' } } as never)
    answer(thread('t2'))
    await running
    expect(store.byId.t2).toBeUndefined()
  })
})

describe('restricted thread inserts', () => {
  it('an insert in a channel this user views is read at once; one in a channel it cannot view is not', async () => {
    const store = useThreadsStore()
    const viewable = (channelId: string) => channelId === 'private'
    service.getThreadRow.mockResolvedValue(thread('t1'))
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't1', channel_id: 'private' } }, viewable)
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't2', channel_id: 'hidden' } }, viewable)

    expect(service.getThreadRow.mock.calls).toEqual([['t1']])
    expect(store.byId.t1?.id).toBe('t1')
    expect(store.byId.t2).toBeUndefined()
  })

  it('a new thread and the updates that follow it make two reads, and it is not joined', async () => {
    const store = useThreadsStore()
    service.getThreadRow.mockResolvedValueOnce(thread('t1'))
    service.getThreadRow.mockResolvedValueOnce(thread('t1', { message_count: 1 }))
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't1', channel_id: 'private' } }, canView)
    expect(store.byId.t1?.id).toBe('t1')
    for (let i = 0; i < 3; i++) await store.applyBroadcast(update('t1'), canView)
    await vi.advanceTimersByTimeAsync(RESTRICTED_READ_DELAY * 2)

    expect(service.getThreadRow).toHaveBeenCalledTimes(2)
    expect(store.byId.t1.message_count).toBe(1)
    expect(store.byId.t1.is_member).toBe(false)
    expect(service.isThreadMember).not.toHaveBeenCalled()
  })
})

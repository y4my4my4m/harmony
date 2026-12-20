/**
 * A restricted thread event of a channel this user cannot view is not read back: every online
 * member of the server receives it. A thread's gap read starts after the newest reply realtime or
 * a read delivered.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Message } from '@/types'

const service = vi.hoisted(() => ({
  getThreadRow: vi.fn(),
  isThreadMember: vi.fn(),
}))

vi.mock('@/services/ThreadService', () => ({ threadService: service }))

import { useThreadsStore, fillThreadGap, landThreadReply } from '@/stores/useThreads'
import { forgetAnswered, noteAnswered } from '@/stores/shared/gapFill'

const thread = (id: string, channelId: string) => ({
  id, channel_id: channelId, parent_message_id: `p-${id}`, name: id, created_by: 'someone',
  created_at: '2026-09-01T00:00:00Z', archived: false, locked: false, auto_archive_duration: 1440,
  message_count: 0, member_count: 1,
})
const reply = (id: string, at: string) =>
  ({ id, created_at: new Date(at), user_id: 'u', content: [], thread_id: 't' } as unknown as Message)

beforeEach(() => {
  setActivePinia(createPinia())
  service.getThreadRow.mockReset()
  service.isThreadMember.mockReset()
  forgetAnswered()
})

describe('restricted thread events', () => {
  it('reads none for a channel this user cannot view', async () => {
    const store = useThreadsStore()
    const canView = (channelId: string) => channelId === 'open'
    await store.applyBroadcast({ type: 'thread:update', restricted: true, new: { id: 't1', channel_id: 'hidden' } }, canView)
    expect(service.getThreadRow).not.toHaveBeenCalled()
    expect(store.byId.t1).toBeUndefined()
  })

  it('reads one for a channel this user views, and one without channel_id', async () => {
    const store = useThreadsStore()
    const canView = (channelId: string) => channelId === 'open'
    service.getThreadRow.mockResolvedValueOnce(thread('t1', 'open'))
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't1', channel_id: 'open' } }, canView)
    service.getThreadRow.mockResolvedValueOnce(thread('t2', 'open'))
    await store.applyBroadcast({ type: 'thread:insert', restricted: true, new: { id: 't2' } }, canView)
    expect(service.getThreadRow.mock.calls).toEqual([['t1'], ['t2']])
    expect(Object.keys(store.byId).sort()).toEqual(['t1', 't2'])
  })
})

describe('thread gap cursor', () => {
  it('reads after the newest delivered reply, past one only its send answer showed', async () => {
    const list = [reply('a', '2026-11-01T00:00:00Z'), reply('mine', '2026-11-01T00:05:00Z')]
    noteAnswered('mine')
    const read = vi.fn(async () => ({ messages: [reply('b', '2026-11-01T00:01:00Z'), reply('mine', '2026-11-01T00:05:00Z')], has_more: false }))
    const gap = await fillThreadGap(() => list, read)
    expect(read).toHaveBeenCalledWith({ after: '2026-11-01T00:00:00.000Z' })
    expect(gap!.messages.map(m => m.id)).toEqual(['a', 'b', 'mine'])
  })

  it('takes such a reply as the cursor once realtime delivers it', async () => {
    const list = [reply('a', '2026-11-01T00:00:00Z'), reply('mine', '2026-11-01T00:05:00Z')]
    noteAnswered('mine')
    landThreadReply(list, reply('mine', '2026-11-01T00:05:00Z'))
    const read = vi.fn(async () => ({ messages: [], has_more: false }))
    await fillThreadGap(() => list, read)
    expect(read).toHaveBeenCalledWith({ after: '2026-11-01T00:05:00.000Z' })
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { supabase } from '@/supabase'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useThreadsStore } from '@/stores/useThreads'

// The server-structure topic back after a drop announces it (server-structure:resumed): events
// sent while it was down reached no client. Its first join announces nothing. A thread event is
// handed the visibility of the server's loaded channel list.

type Opened = { status?: (s: string, e?: Error) => void; handler?: (p: any) => unknown }

function captureChannels(): Opened[] {
  const opened: Opened[] = []
  vi.mocked(supabase.channel).mockImplementation((() => {
    const record: Opened = {}
    opened.push(record)
    const channel: any = {
      on: vi.fn((_kind: string, _filter: unknown, cb: (p: any) => unknown) => { record.handler = cb; return channel }),
      subscribe: vi.fn((cb: (s: string, e?: Error) => void) => { record.status = cb; return channel }),
    }
    return channel
  }) as any)
  return opened
}

describe('server-structure resumed', () => {
  const resumed: unknown[] = []
  const listener = (event: Event) => resumed.push((event as CustomEvent).detail)

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    resumed.length = 0
    window.addEventListener('server-structure:resumed', listener)
  })

  afterEach(() => {
    window.removeEventListener('server-structure:resumed', listener)
    vi.useRealTimers()
  })

  it('fires on a SUBSCRIBED after a drop, not on the first join', async () => {
    const opened = captureChannels()
    const store = useServerChannelStore()
    store.currentServerId = 'srv-1'
    vi.spyOn(store, 'fetchCategoriesAndChannels').mockResolvedValue(undefined)
    await store.subscribeToServerStructure('srv-1')

    opened[0].status!('SUBSCRIBED')
    expect(resumed).toEqual([])

    opened[0].status!('CLOSED')
    await vi.advanceTimersByTimeAsync(7_500)
    opened.at(-1)!.status!('SUBSCRIBED')
    expect(resumed).toEqual([{ serverId: 'srv-1' }])
  })

  it('hands a thread event the visibility of the loaded channel list', async () => {
    const opened = captureChannels()
    const store = useServerChannelStore()
    store.currentServerId = 'srv-1'
    store._loadedCategoriesServerId = 'srv-1'
    store.channels = [{ id: 'open', server_id: 'srv-1' } as any]
    const apply = vi.spyOn(useThreadsStore(), 'applyBroadcast').mockResolvedValue(undefined)
    await store.subscribeToServerStructure('srv-1')

    const event = { type: 'thread:update', restricted: true, new: { id: 't1', channel_id: 'hidden' } }
    await opened[0].handler!({ payload: event })
    expect(apply).toHaveBeenCalledTimes(1)
    const canView = apply.mock.calls[0][1]!
    expect([canView('open'), canView('hidden')]).toEqual([true, false])
  })
})

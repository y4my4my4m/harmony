/**
 * A restricted channel or category read back after the person switched servers stays out of the
 * server now shown. Thread events are read back only for channels the loaded list holds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { supabase } from '@/supabase'
import { useServerChannelStore } from '@/stores/useServerChannel'

function deferredRead(table: string) {
  let answer: (value: { data: unknown; error: unknown }) => void = () => {}
  const pending = new Promise<{ data: unknown; error: unknown }>((resolve) => { answer = resolve })
  vi.mocked(supabase.from).mockImplementation(((name: string) => {
    if (name !== table) throw new Error(`unexpected table ${name}`)
    return { select: () => ({ eq: () => ({ maybeSingle: () => pending }) }) }
  }) as any)
  return answer
}

describe('restricted reads across a server switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(supabase.from).mockReset()
  })

  it('adds no channel of the server left during the read', async () => {
    const store = useServerChannelStore()
    store.currentServerId = 's1'
    const answer = deferredRead('channels')
    const read = store._reconcileRestrictedChannel({ type: 'channel:insert', restricted: true, new: { id: 'c1' } })
    store.currentServerId = 's2'
    store.channels = [{ id: 'c2', server_id: 's2', name: 'general', type: 0 } as any]
    answer({ data: { id: 'c1', server_id: 's1', name: 'mods', type: 0, order: 1 }, error: null })
    await read
    expect(store.channels.map(c => c.id)).toEqual(['c2'])
  })

  it('adds no category of the server left during the read', async () => {
    const store = useServerChannelStore()
    store.currentServerId = 's1'
    const answer = deferredRead('channel_categories')
    const read = store._reconcileRestrictedCategory({ type: 'category:insert', restricted: true, new: { id: 'k1' } })
    store.currentServerId = 's2'
    answer({ data: { id: 'k1', server_id: 's1', name: 'Staff', order: 0 }, error: null })
    await read
    expect(store.categories).toEqual([])
  })

  it('adds the channel when the server is still the one shown', async () => {
    const store = useServerChannelStore()
    store.currentServerId = 's1'
    const answer = deferredRead('channels')
    const read = store._reconcileRestrictedChannel({ type: 'channel:insert', restricted: true, new: { id: 'c1' } })
    answer({ data: { id: 'c1', server_id: 's1', name: 'mods', type: 0, order: 1 }, error: null })
    await read
    expect(store.channels.map(c => c.id)).toEqual(['c1'])
  })
})

describe('channel visibility for thread events', () => {
  it('follows the loaded channel list of the server, and answers yes before it is loaded', () => {
    setActivePinia(createPinia())
    const store = useServerChannelStore()
    store._loadedCategoriesServerId = 's1'
    store.channels = [{ id: 'open', server_id: 's1' } as any]
    expect(store._channelVisible('s1', 'open')).toBe(true)
    expect(store._channelVisible('s1', 'hidden')).toBe(false)
    expect(store._channelVisible('s2', 'anything')).toBe(true)
  })
})

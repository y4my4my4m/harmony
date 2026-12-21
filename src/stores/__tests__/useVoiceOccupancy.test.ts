/**
 * useVoiceOccupancyStore: get_voice_occupancy on start, voice:occupancy applied between reads (also over
 * a read in flight), a reconnect reads again, a server left drops out, the user's own call counts on
 * a copy without a row, and rosterOf groups callers by channel in channel order, cached until the
 * server's next voice:occupancy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

const handlers = new Map<string, (data: Record<string, unknown>) => void>()
vi.mock('@/services/UserEventChannel', () => ({
  userEventChannel: {
    connect: vi.fn(),
    on: vi.fn((type: string, handler: (data: Record<string, unknown>) => void) => {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    }),
  },
}))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentContext: vi.fn(async () => ({ isAuthenticated: true, profileId: 'me' })) },
}))

const voice = reactive({
  isConnected: false,
  currentServerId: null as string | null,
  currentChannelId: null as string | null,
  effectiveChannelName: null as string | null,
  localState: { userId: 'me' },
})
vi.mock('@/stores/unifiedVoiceChannel', () => ({ useUnifiedVoiceChannelStore: () => voice }))

let activityRows: Array<{ server_id: string; channel_id: string }> = []
let rpcGate: Promise<void> = Promise.resolve()
let rosterRows: Array<{ channel_id: string; user_id: string; channels: { name: string; position: number } }> = []
const rosterReads = vi.fn()
vi.mock('@/supabase', () => ({
  supabase: {
    rpc: vi.fn(async (name: string) => {
      expect(name).toBe('get_voice_occupancy')
      await rpcGate
      return { data: activityRows.map((r) => ({ ...r })), error: null }
    }),
    from: vi.fn((table: string) => {
      expect(table).toBe('voice_channel_participants')
      const query = {
        select: () => query,
        eq: (column: string, value: string) => { rosterReads(column, value); return query },
        order: async () => ({ data: rosterRows, error: null }),
      }
      return query
    }),
  },
}))

import { useVoiceOccupancyStore } from '../useVoiceOccupancy'
import { supabase } from '@/supabase'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setActivePinia(createPinia())
  handlers.clear()
  activityRows = []
  rosterRows = []
  rpcGate = Promise.resolve()
  rosterReads.mockClear()
  vi.mocked(supabase.rpc).mockClear()
  Object.assign(voice, { isConnected: false, currentServerId: null, currentChannelId: null, effectiveChannelName: null })
})

afterEach(() => vi.useRealTimers())

describe('useVoiceOccupancyStore', () => {
  it('reads the occupied channels on start', async () => {
    activityRows = [{ server_id: 'S1', channel_id: 'v1' }, { server_id: 'S1', channel_id: 'v2' }, { server_id: 'S2', channel_id: 'v3' }]
    const store = useVoiceOccupancyStore()
    await store.start()
    await flush()
    expect(store.isActive('S1')).toBe(true)
    expect(store.isActive('S2')).toBe(true)
    expect(store.isActive('S3')).toBe(false)
    expect([...store.occupied.get('S1')!]).toEqual(['v1', 'v2'])
  })

  it('applies voice:occupancy: a server is active while any of its channels is', async () => {
    const store = useVoiceOccupancyStore()
    await store.start()
    await flush()
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v1', active: true })
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v2', active: true })
    expect(store.isActive('S1')).toBe(true)
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v1', active: false })
    expect(store.isActive('S1')).toBe(true)
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v2', active: false })
    expect(store.isActive('S1')).toBe(false)
    expect(store.occupied.has('S1')).toBe(false)
  })

  it('keeps a voice:occupancy that arrives while a read is in flight', async () => {
    let open!: () => void
    rpcGate = new Promise((resolve) => { open = resolve })
    activityRows = [{ server_id: 'S1', channel_id: 'v1' }]
    const store = useVoiceOccupancyStore()
    await store.start()
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v1', active: false })
    handlers.get('voice:occupancy')!({ server_id: 'S2', channel_id: 'v9', active: true })
    open()
    await flush()
    expect(store.isActive('S1')).toBe(false)
    expect(store.isActive('S2')).toBe(true)
  })

  it('reads again after a reconnect, and drops a server the user left', async () => {
    const store = useVoiceOccupancyStore()
    await store.start()
    await flush()
    activityRows = [{ server_id: 'S1', channel_id: 'v1' }]
    handlers.get('_reconnected')!({})
    await flush()
    expect(supabase.rpc).toHaveBeenCalledTimes(2)
    expect(store.isActive('S1')).toBe(true)
    handlers.get('server:left')!({ server_id: 'S1' })
    expect(store.isActive('S1')).toBe(false)
  })

  it("counts the user's own call where no row records it", async () => {
    const store = useVoiceOccupancyStore()
    await store.start()
    await flush()
    expect(store.isActive('COPY')).toBe(false)
    Object.assign(voice, { isConnected: true, currentServerId: 'COPY' })
    expect(store.isActive('COPY')).toBe(true)
  })

  it('stops listening when its last user stops', async () => {
    const store = useVoiceOccupancyStore()
    await store.start()
    await store.start()
    store.stop()
    expect(handlers.has('voice:occupancy')).toBe(true)
    store.stop()
    expect(handlers.has('voice:occupancy')).toBe(false)
  })

  it('lists callers by channel in channel order, cached until the server changes', async () => {
    rosterRows = [
      { channel_id: 'v2', user_id: 'u3', channels: { name: 'Games', position: 2 } },
      { channel_id: 'v1', user_id: 'u1', channels: { name: 'Lounge', position: 1 } },
      { channel_id: 'v1', user_id: 'u2', channels: { name: 'Lounge', position: 1 } },
    ]
    const store = useVoiceOccupancyStore()
    await store.start()
    expect(await store.rosterOf('S1')).toEqual([
      { channelId: 'v1', name: 'Lounge', userIds: ['u1', 'u2'] },
      { channelId: 'v2', name: 'Games', userIds: ['u3'] },
    ])
    expect(rosterReads).toHaveBeenCalledWith('server_id', 'S1')
    await store.rosterOf('S1')
    expect(rosterReads).toHaveBeenCalledTimes(1)
    handlers.get('voice:occupancy')!({ server_id: 'S1', channel_id: 'v3', active: true })
    await store.rosterOf('S1')
    expect(rosterReads).toHaveBeenCalledTimes(2)
  })

  it("adds the user's own call to a copy's roster", async () => {
    rosterRows = [{ channel_id: 'v1', user_id: 'host1', channels: { name: 'Lounge', position: 1 } }]
    Object.assign(voice, { isConnected: true, currentServerId: 'COPY', currentChannelId: 'v1', effectiveChannelName: 'Lounge' })
    const store = useVoiceOccupancyStore()
    expect(await store.rosterOf('COPY')).toEqual([{ channelId: 'v1', name: 'Lounge', userIds: ['host1', 'me'] }])
  })
})

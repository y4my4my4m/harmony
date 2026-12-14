import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// Two server switches in quick succession: the newest switch's topic is the one left open, and
// its roster the one shown, whichever topic close resolves last.

const realtime = vi.hoisted(() => {
  const opened: Array<{ topic: string; closed: boolean }> = []
  return {
    opened,
    // Holds the next removeChannel until released.
    hold: null as null | Promise<void>,
    channel: (topic: string) => {
      const record = { topic, closed: false }
      opened.push(record)
      const ch: any = {
        topic,
        record,
        on: () => ch,
        subscribe: () => ch,
        unsubscribe: async () => 'ok',
        send: () => Promise.resolve('ok'),
      }
      return ch
    },
  }
})
const db = vi.hoisted(() => ({
  rows: [] as Array<{ channel_id: string; user_id: string; server_id: string }>,
}))

vi.mock('@/supabase', () => ({
  SUPABASE_URL: 'https://db.harmony.test',
  SUPABASE_ANON_KEY: 'anon-key',
  supabase: {
    channel: realtime.channel,
    removeChannel: async (ch: any) => {
      const hold = realtime.hold
      realtime.hold = null
      if (hold) await hold
      ch.record.closed = true
      return 'ok'
    },
    rpc: async () => ({ data: [], error: null }),
    from: () => ({
      select: () => ({
        eq: async (_col: string, serverId: string) => ({
          data: db.rows.filter((r) => r.server_id === serverId).map(({ channel_id, user_id }) => ({ channel_id, user_id })),
          error: null,
        }),
        in: () => ({ eq: async () => ({ data: [], error: null }) }),
      }),
    }),
  },
}))
vi.mock('@/services/ProfileService', () => ({ updateUserStatus: vi.fn() }))
vi.mock('@/services/userDataService', () => ({ userDataService: { getAllUsers: () => [], ensureUsersLoaded: vi.fn(async () => undefined) } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' } } }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: { id: 'me' } }) }))
vi.mock('@/stores/unifiedVoiceChannel', () => ({
  useUnifiedVoiceChannelStore: () => ({ isConnected: false, currentChannelId: null, currentServerId: null, localState: { userId: 'me' } }),
}))
vi.mock('@/stores/voiceModeration', () => ({ useVoiceModerationStore: () => ({ load: vi.fn(async () => undefined), apply: vi.fn(), recheckGrants: vi.fn() }) }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { useServerUsersStore } from '@/stores/useServerUsers'

const open = () => realtime.opened.filter((o) => !o.closed && o.topic.startsWith('voice-channels:')).map((o) => o.topic)

beforeEach(() => {
  setActivePinia(createPinia())
  realtime.opened.length = 0
  realtime.hold = null
  db.rows = [
    { server_id: 'a', channel_id: 'a1', user_id: 'alice' },
    { server_id: 'b', channel_id: 'b1', user_id: 'bob' },
    { server_id: 'c', channel_id: 'c1', user_id: 'carol' },
  ]
})

afterEach(() => {
  useServerUsersStore().cleanup()
})

describe('voice topic across quick server switches', () => {
  it('keeps the newest switch topic and roster when an earlier close resolves last', async () => {
    const store = useServerUsersStore()
    await store.setupVoiceChannelBroadcast('a')
    expect(open()).toEqual(['voice-channels:a'])

    let release!: () => void
    realtime.hold = new Promise<void>((r) => { release = r })
    const toB = store.setupVoiceChannelBroadcast('b')
    const toC = store.setupVoiceChannelBroadcast('c')
    await toC
    release()
    await toB
    await new Promise((r) => setTimeout(r, 0))

    expect(store.voiceBroadcastServerId).toBe('c')
    expect(open()).toEqual(['voice-channels:c'])
    expect(store.getUsersInVoiceChannel('c1')).toEqual(['carol'])
    expect(store.getUsersInVoiceChannel('b1')).toEqual([])
  })

  it('opens nothing for a setup that a sign-out superseded', async () => {
    const store = useServerUsersStore()
    await store.setupVoiceChannelBroadcast('a')
    let release!: () => void
    realtime.hold = new Promise<void>((r) => { release = r })
    const toB = store.setupVoiceChannelBroadcast('b')
    store.cleanup()
    release()
    await toB
    expect(store.voiceBroadcastServerId).toBeNull()
    expect(open()).toEqual([])
  })
})

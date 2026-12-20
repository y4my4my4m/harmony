/**
 * reset() at sign-out: the account's mutes leave, a read or write of the first account that
 * answers later applies nothing, and the next account listens for notification_settings:changed
 * again (UserEventChannel.disconnect drops every handler).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@/router', () => ({ default: { push: vi.fn() } }))
const handlers = vi.hoisted(() => new Map<string, (payload: Record<string, unknown>) => void>())
vi.mock('@/services/UserEventChannel', () => ({
  userEventChannel: {
    on: vi.fn((type: string, handler: (payload: Record<string, unknown>) => void) => {
      handlers.set(type, handler)
      return () => { if (handlers.get(type) === handler) handlers.delete(type) }
    }),
    disconnect: vi.fn(() => handlers.clear()),
  },
}))

import { supabase } from '@/supabase'
import { userEventChannel } from '@/services/UserEventChannel'
import { useServerNotificationSettingsStore } from '@/stores/useServerNotificationSettings'

const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>

const state = (serverId: string, muted: boolean) => ({
  server_id: serverId,
  muted,
  muted_until: null,
  level: null,
  server_default: 'mentions',
  suppress_everyone: false,
  suppress_roles: false,
  push_notifications: true,
  overrides: [],
  channels: [],
  categories: [],
})

function held() {
  let answer: (value: unknown) => void = () => {}
  const promise = new Promise((resolve) => { answer = resolve })
  return { promise, answer }
}

beforeEach(() => {
  setActivePinia(createPinia())
  rpc.mockReset()
  handlers.clear()
})

describe('server notification settings at sign-out', () => {
  it('drops the first account\'s mutes and a read of it that answers later', async () => {
    rpc.mockResolvedValueOnce({ data: state('a-server', true), error: null })
    const store = useServerNotificationSettingsStore()
    await store.load('a-server')
    expect(store.settingsFor('a-server')?.muted).toBe(true)

    const late = held()
    rpc.mockReturnValueOnce(late.promise)
    const loading = store.load('a-private', true)
    store.reset()
    late.answer({ data: state('a-private', true), error: null })
    await loading
    expect(store.settingsFor('a-server')).toBeNull()
    expect(store.settingsFor('a-private')).toBeNull()
  })

  it('applies nothing of a write that answers after the reset', async () => {
    rpc.mockResolvedValueOnce({ data: state('a-server', false), error: null })
    const store = useServerNotificationSettingsStore()
    await store.load('a-server')
    const late = held()
    rpc.mockReturnValueOnce(late.promise)
    const writing = store.setServerMute('a-server', null)
    store.reset()
    late.answer({ data: state('a-server', true), error: null })
    await writing
    expect(store.settingsFor('a-server')).toBeNull()
    expect(store.saving).toBe(0)
  })

  it('listens again for the next account', async () => {
    rpc.mockResolvedValue({ data: state('a-server', false), error: null })
    const store = useServerNotificationSettingsStore()
    await store.load('a-server')
    userEventChannel.disconnect()
    store.reset()

    rpc.mockResolvedValue({ data: state('b-server', false), error: null })
    await store.load('b-server')
    expect(handlers.has('notification_settings:changed')).toBe(true)

    rpc.mockResolvedValue({ data: state('b-server', true), error: null })
    handlers.get('notification_settings:changed')!({ server_id: 'b-server' })
    await vi.waitFor(() => expect(store.settingsFor('b-server')?.muted).toBe(true))
  })
})

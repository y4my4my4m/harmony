/**
 * One subscription per topic: a second subscribe of the name replaces the first. The function the
 * first returned removes nothing once replaced; the replacement keeps its channel and handlers.
 * With gapFillOnJoin the first SUBSCRIBED fires onReconnected once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const rt = vi.hoisted(() => {
  const channels: Array<{ name: string; emit: (s: string, err?: Error) => void; removed: boolean }> = []
  const supabase = {
    channel: vi.fn((name: string) => {
      const entry = { name, emit: (_s: string, _err?: Error) => {}, removed: false }
      const ch: any = {
        on: () => ch,
        subscribe: (cb: (s: string, err?: Error) => void) => {
          entry.emit = cb
          return ch
        },
        __entry: entry,
      }
      channels.push(entry)
      return ch
    }),
    removeChannel: vi.fn((ch: any) => {
      ch.__entry.removed = true
      ch.__entry.emit('CLOSED')
      return Promise.resolve('ok')
    }),
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
    realtime: { accessTokenValue: 'token' },
  }
  return { channels, supabase }
})

vi.mock('@/supabase', () => ({ supabase: rt.supabase }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { RealtimeConnectionManagerService } from '@/services/RealtimeConnectionManager'

const NAME = 'channel-messages-x'
let manager: RealtimeConnectionManagerService

beforeEach(() => {
  rt.channels.length = 0
  manager = new RealtimeConnectionManagerService()
})

afterEach(() => {
  manager.cleanup()
})

describe('RealtimeConnectionManager subscription release', () => {
  it("leaves the replacement's subscription when the replaced one is released", () => {
    const releaseFirst = manager.subscribeBroadcast({ channelName: NAME, broadcasts: [{ event: 'reaction_event', handler: vi.fn() }] })
    const releaseSecond = manager.subscribeBroadcast({ channelName: NAME, broadcasts: [{ event: 'message_event', handler: vi.fn() }] })
    const [first, second] = rt.channels
    expect(first.removed).toBe(true)

    releaseFirst()
    expect(manager.hasSubscription(NAME)).toBe(true)
    expect(second.removed).toBe(false)

    releaseSecond()
    expect(manager.hasSubscription(NAME)).toBe(false)
    expect(second.removed).toBe(true)
  })

  it('applies to every subscribe form', () => {
    const releaseTable = manager.subscribeToTable({ channelName: NAME, table: 'messages', onInsert: vi.fn() })
    manager.subscribeToMultipleTables({ channelName: NAME, tables: [{ table: 'messages', onInsert: vi.fn() }] })
    releaseTable()
    expect(manager.hasSubscription(NAME)).toBe(true)

    const releaseMulti = manager.subscribeToMultipleTables({ channelName: NAME, tables: [{ table: 'messages', onInsert: vi.fn() }] })
    manager.subscribe({ channelName: NAME, table: 'messages', onPayload: vi.fn() })
    releaseMulti()
    expect(manager.hasSubscription(NAME)).toBe(true)
  })

  it('removes by name for the owner of the name', () => {
    manager.subscribeBroadcast({ channelName: NAME, broadcasts: [] })
    manager.unsubscribe(NAME)
    expect(manager.hasSubscription(NAME)).toBe(false)
  })
})

describe('RealtimeConnectionManager gapFillOnJoin', () => {
  it('fires onReconnected on the first SUBSCRIBED, then on rejoins only', () => {
    const onReconnected = vi.fn()
    manager.subscribeBroadcast({ channelName: NAME, broadcasts: [], gapFillOnJoin: true, onReconnected })
    const channel = rt.channels.at(-1)!
    channel.emit('SUBSCRIBED')
    expect(onReconnected).toHaveBeenCalledTimes(1)
    channel.emit('SUBSCRIBED')
    expect(onReconnected).toHaveBeenCalledTimes(1)
  })

  it('leaves the first SUBSCRIBED alone without it', () => {
    const onReconnected = vi.fn()
    manager.subscribeBroadcast({ channelName: NAME, broadcasts: [], onReconnected })
    rt.channels.at(-1)!.emit('SUBSCRIBED')
    expect(onReconnected).not.toHaveBeenCalled()
  })
})

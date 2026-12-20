/**
 * A slash command line without a reply sits among messages by the database clock, the clock of
 * their created_at: its client time plus the offset serverClockOffset measures.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { placeByTime } from '@/utils/placeByTime'

vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/botCommandService', () => ({ getMyBotInteractions: vi.fn() }))
vi.mock('@/services/userDataService', () => ({ userDataService: { primeBots: vi.fn(), ensureBotsLoaded: vi.fn(async () => {}) } }))
vi.mock('@/stores/useChat', () => ({ useChatStore: () => ({ currentChannelId: '', revalidateRecentMessages: vi.fn() }) }))
// The database clock runs two minutes ahead of this client's.
const offset = vi.hoisted(() => vi.fn(async () => 120_000))
vi.mock('@/services/activities/activityService', () => ({ serverClockOffset: offset }))

import { interactionTime, useBotInteractionsStore } from '@/stores/useBotInteractions'

const CHANNEL = '11111111-1111-4111-8111-111111111111'
const bot = { id: 'b0000000-0000-4000-8000-000000000001', username: 'weatherbot', display_name: 'Weatherbot', avatar_url: null }

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('slash command line time', () => {
  it('places an offline line after a message the database wrote a minute earlier, reading the clock once', async () => {
    const store = useBotInteractionsStore()
    store.addLocalFailure({ bot, channelId: CHANNEL, threadId: null, commandName: 'weather', error: 'offline' })
    store.addLocalFailure({ bot, channelId: CHANNEL, threadId: null, commandName: 'ping', error: 'offline' })
    await vi.advanceTimersByTimeAsync(0)
    expect(offset).toHaveBeenCalledTimes(1)
    const [row] = store.rowsFor(CHANNEL, null)
    expect(interactionTime(row)).toBe(row.at + 120_000)

    // created_at of the newest message: the database clock one minute before the invocation.
    const message = { id: 'm1', at: row.at + 120_000 - 60_000 }
    const placed = placeByTime([message], [row], (m) => m.at, interactionTime, (r) => ({ id: r.id, at: 0 }), true)
    expect(placed.map((item) => item.id)).toEqual(['m1', row.id])
  })
})

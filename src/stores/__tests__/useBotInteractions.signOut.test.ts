/**
 * An invoke answered after sign-out is the signed-out account's: its line and its bot stay out of
 * the next account's lists and user cache.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/botCommandService', () => ({ getMyBotInteractions: vi.fn(async () => []) }))
const us = vi.hoisted(() => ({ session: 1, primed: [] as Array<{ ids: string[]; session?: number }> }))
vi.mock('@/services/userDataService', () => ({
  userDataService: {
    currentSession: () => us.session,
    primeBots: (rows: Array<{ id: string }>, session?: number) => {
      if (session !== undefined && session !== us.session) return
      us.primed.push({ ids: rows.map((row) => row.id), session })
    },
    ensureBotsLoaded: vi.fn(async () => {}),
  },
}))
vi.mock('@/stores/useChat', () => ({ useChatStore: () => ({ currentChannelId: '', revalidateRecentMessages: vi.fn() }) }))
vi.mock('@/services/activities/activityService', () => ({ serverClockOffset: async () => 0 }))

import { useBotInteractionsStore } from '@/stores/useBotInteractions'

const CHANNEL = '11111111-1111-4111-8111-111111111111'
const bot = { id: 'b0000000-0000-4000-8000-000000000001', username: 'weatherbot', display_name: 'Weatherbot', avatar_url: null }
const ID = 'a0000000-0000-4000-8000-000000000001'

beforeEach(() => {
  setActivePinia(createPinia())
  us.session = 1
  us.primed.length = 0
})

describe('bot interaction lines across sign-out', () => {
  it('an accepted invoke answered under the next session adds nothing', () => {
    const store = useBotInteractionsStore()
    const session = us.session
    store.reset()
    us.session = 2
    store.addInvoked({
      result: { id: ID, respond_in_ms: 5000, expires_in_ms: 900000 },
      bot, channelId: CHANNEL, threadId: null, commandName: 'weather', session,
    })
    expect(store.rows).toEqual({})
    expect(us.primed).toEqual([])
  })

  it('an offline refusal answered under the next session adds nothing', () => {
    const store = useBotInteractionsStore()
    const session = us.session
    store.reset()
    us.session = 2
    store.addLocalFailure({ bot, channelId: CHANNEL, threadId: null, commandName: 'weather', error: 'offline', session })
    expect(store.rows).toEqual({})
    expect(us.primed).toEqual([])
  })

  it('an invoke answered under its own session adds its line and bot', () => {
    const store = useBotInteractionsStore()
    store.addInvoked({
      result: { id: ID, respond_in_ms: 5000, expires_in_ms: 900000 },
      bot, channelId: CHANNEL, threadId: null, commandName: 'weather', session: us.session,
    })
    expect(Object.keys(store.rows)).toEqual([ID])
    expect(us.primed.map((p) => p.ids)).toEqual([[bot.id]])
  })
})

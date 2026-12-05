/**
 * One slash command line of the invoker: thinking, a private reply with Dismiss, did not
 * respond, offline, can't post. Its place among the messages is MessageDisplay's
 * (MessageDisplay.interactionHeader.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/composables/useT', async () => {
  const { createI18n } = await import('vue-i18n')
  const en = (await import('@/locales/en.json')).default
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
  return { useT: () => ({ t: i18n.global.t, locale: i18n.global.locale }) }
})
vi.mock('@/composables/useInstanceMediaHidden', async () => {
  const { computed } = await import('vue')
  return { useServerMediaHidden: () => computed(() => false) }
})
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/botCommandService', () => ({ getMyBotInteractions: vi.fn(async () => null) }))

import BotInteractionNotice from '../BotInteractionNotice.vue'
import { useBotInteractionsStore } from '@/stores/useBotInteractions'

const CHANNEL = '11111111-1111-4111-8111-111111111111'
const ID = 'a0000000-0000-4000-8000-000000000001'
const bot = { id: 'b0000000-0000-4000-8000-000000000001', username: 'weatherbot', display_name: 'Weatherbot', avatar_url: null }

let wrapper: VueWrapper | null = null

async function render(id = ID) {
  wrapper = mount(BotInteractionNotice, {
    props: { row: useBotInteractionsStore().rows[id] },
    global: { stubs: { Avatar: true, Icon: true, UnifiedMessageContent: { props: ['content'], template: '<div class="umc">{{ content[0].text }}</div>' } } },
  })
  await flushPromises()
  return wrapper
}

const invoke = () => useBotInteractionsStore().addInvoked({
  result: { id: ID, respond_in_ms: 5000, expires_in_ms: 900000 },
  bot,
  channelId: CHANNEL,
  threadId: null,
  commandName: 'weather',
})

const notice = () => wrapper!.find('[data-testid="bot-interaction-notice"]')

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.useRealTimers()
})

describe('BotInteractionNotice', () => {
  it('says the bot is thinking, then that it did not respond', async () => {
    invoke()
    await render()
    expect(notice().attributes()).toMatchObject({ 'data-interaction-id': ID, 'data-status': 'pending' })
    expect(notice().text().replace(/\s+/g, ' ')).toContain('You used /weather · Weatherbot is thinking…')
    expect(wrapper!.find('[data-testid="bot-interaction-dismiss"]').exists()).toBe(false)

    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(notice().attributes('data-status')).toBe('timed_out')
    expect(notice().text()).toContain('Weatherbot did not respond.')
    await wrapper!.get('[data-testid="bot-interaction-dismiss"]').trigger('click')
    expect(useBotInteractionsStore().rows[ID]).toBeUndefined()
  })

  it('shows a private reply, marked as visible to the invoker only', async () => {
    invoke()
    const store = useBotInteractionsStore()
    const row = store.rows[ID]
    row.status = 'responded'
    row.ephemeral = true
    row.replies = [{ id: 'r1', content: [{ type: 'text', text: 'Sunny in Tokyo' }], created_at: '', edited_at: null }]
    await render()
    expect(notice().attributes('data-status')).toBe('responded')
    expect(wrapper!.get('[data-testid="bot-interaction-reply"]').text()).toBe('Sunny in Tokyo')
    expect(notice().text().replace(/\s+/g, ' ')).toContain('Only you can see this · Dismiss')
    expect(notice().text()).toContain('Weatherbot')
  })

  it('names offline and channel refusals', async () => {
    const store = useBotInteractionsStore()
    store.addLocalFailure({ bot, channelId: CHANNEL, threadId: null, commandName: 'weather', error: 'offline' })
    store.addLocalFailure({ bot, channelId: CHANNEL, threadId: null, commandName: 'weather', error: 'bot_cannot_post' })
    const [offline, cannotPost] = store.rowsFor(CHANNEL, null)
    await render(offline.id)
    expect(notice().attributes('data-status')).toBe('offline')
    expect(notice().text()).toContain('Weatherbot is offline.')
    wrapper!.unmount()
    await render(cannotPost.id)
    expect(notice().attributes('data-status')).toBe('failed')
    expect(notice().text()).toContain("Weatherbot can't post in this channel.")
  })
})

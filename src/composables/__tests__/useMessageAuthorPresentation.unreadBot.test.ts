import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, defineComponent, reactive, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'
import type { Message } from '@/types'

// A bot author outside the user cache: blank while its first read runs, "Unknown bot" once a read
// ended without a row, asked again each time its retry time passes, named once a read answers.

const BOT = 'b0000000-0000-4000-8000-0000000000b1'

const cache = vi.hoisted(() => ({
  users: null as unknown as Map<string, { displayName: string; avatarUrl?: string }>,
  retryAt: 0,
  answer: null as null | { displayName: string },
  reads: 0,
}))

vi.mock('@/services/userDataService', () => ({
  userDataService: {
    // As the service: a cached bot is fresh, one inside its retry time is not asked.
    ensureBotsLoaded: vi.fn(async () => {
      if (cache.users.has(BOT) || Date.now() < cache.retryAt) return
      cache.reads++
      if (cache.answer) {
        cache.users.set(BOT, cache.answer)
        cache.retryAt = 0
      } else {
        cache.retryAt = Date.now() + 30_000
      }
    }),
    botRetryDelay: () => Math.max(0, cache.retryAt - Date.now()),
  },
}))
vi.mock('@/composables/useUserData', () => ({
  DEFAULT_USER_COLOR: 'var(--text-primary)',
  useUserData: () => ({
    getUser: (id: string) => computed(() => cache.users.get(id) ?? null),
    getUserDisplayName: () => computed(() => 'Person'),
    getUserAvatarUrl: () => computed(() => '/person.png'),
  }),
}))
vi.mock('@/composables/useNameColor', () => ({ useNameColor: () => ({ nameColor: () => '#fff' }) }))

import { useMessageAuthorPresentation } from '../useMessageAuthorPresentation'

function render() {
  const message = ref({ id: 'm1', bot_id: BOT, user_id: null, created_at: new Date(), content: [], metadata: {} } as unknown as Message)
  let presentation!: ReturnType<typeof useMessageAuthorPresentation>
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
  const wrapper = mount(defineComponent({
    setup() { presentation = useMessageAuthorPresentation(message); return presentation },
    template: '<span>{{ displayName }}</span>',
  }), { global: { plugins: [i18n] } })
  return { wrapper, name: () => presentation.displayName.value }
}

beforeEach(() => {
  vi.useFakeTimers()
  cache.users = reactive(new Map())
  cache.retryAt = 0
  cache.answer = null
  cache.reads = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a bot author the reader cannot read', () => {
  it('reads "Unknown bot" once its read ends without a row', async () => {
    const { wrapper, name } = render()
    expect(name()).toBe('')
    await vi.advanceTimersByTimeAsync(0)
    expect(name()).toBe(en.message.unknownBot)
    wrapper.unmount()
  })

  it('is asked again when its retry time passes, and named once a read answers', async () => {
    const { wrapper, name } = render()
    await vi.advanceTimersByTimeAsync(0)
    expect(cache.reads).toBe(1)

    await vi.advanceTimersByTimeAsync(29_000)
    expect(cache.reads).toBe(1)
    cache.answer = { displayName: 'Ody' }
    await vi.advanceTimersByTimeAsync(1_001)
    expect(cache.reads).toBe(2)
    expect(name()).toBe('Ody')

    await vi.advanceTimersByTimeAsync(120_000)
    expect(cache.reads).toBe(2)
    wrapper.unmount()
  })

  it('stops asking once unmounted', async () => {
    const { wrapper } = render()
    await vi.advanceTimersByTimeAsync(0)
    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(cache.reads).toBe(1)
  })
})

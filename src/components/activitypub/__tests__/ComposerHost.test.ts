/**
 * ComposerHost is the app's one post composer window: openComposer from any page (a post
 * card in a chat message included) opens it as a new post, a reply or a quote.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

const route = vi.hoisted(() => ({ path: '/chat/server-1/channel-1' }))
// Partial: the store imports the router, which calls createRouter.
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRoute: () => route,
}))
// Partial: the store's import graph reaches @/i18n, which calls createI18n.
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))

const ComposerStub = defineComponent({
  name: 'Composer',
  props: ['mode', 'type', 'isOpen', 'replyToPost', 'quotePost', 'quoteAuthor', 'initialContent', 'keepDraft'],
  emits: ['close', 'posted'],
  setup: (props) => () => h('div', { 'data-testid': 'composer-stub', 'data-type': props.type }),
})
// __esModule: defineAsyncComponent unwraps `default` of an ES module only.
vi.mock('../Composer.vue', () => ({ __esModule: true, default: ComposerStub }))

import ComposerHost from '../ComposerHost.vue'
import { useActivityPubStore } from '@/stores/useActivityPub'

const quoted = { id: 'post-1', content: [{ type: 'text', text: 'hello' }], author_id: 'a1' } as any
const author = { id: 'a1', username: 'ana', domain: 'remote.test' } as any

async function mounted() {
  const wrapper = mount(ComposerHost)
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  route.path = '/chat/server-1/channel-1'
  toast.success.mockClear()
})

describe('ComposerHost', () => {
  it('renders nothing until the composer is opened', async () => {
    const wrapper = await mounted()
    expect(wrapper.find('[data-testid="composer-stub"]').exists()).toBe(false)
  })

  it('opens a quote from a chat route, with the quoted post and its author', async () => {
    const wrapper = await mounted()
    useActivityPubStore().openComposer({ quotePost: quoted, quoteAuthor: author })
    await flushPromises()

    const composer = wrapper.getComponent(ComposerStub)
    expect(composer.props()).toMatchObject({ mode: 'modal', type: 'quote', quotePost: quoted, quoteAuthor: author, keepDraft: false })
  })

  it('opens a reply for replyToPost and a new post otherwise', async () => {
    const wrapper = await mounted()
    const store = useActivityPubStore()
    store.openComposer({ replyToPost: quoted })
    await flushPromises()
    expect(wrapper.getComponent(ComposerStub).props()).toMatchObject({ type: 'reply', replyToPost: quoted })

    store.closeComposer()
    store.openComposer()
    await flushPromises()
    expect(wrapper.getComponent(ComposerStub).props()).toMatchObject({ type: 'post', keepDraft: true })
    expect(wrapper.getComponent(ComposerStub).props('replyToPost')).toBeUndefined()
  })

  it('closes through the store, clearing the quote', async () => {
    const wrapper = await mounted()
    const store = useActivityPubStore()
    store.openComposer({ quotePost: quoted, quoteAuthor: author })
    await flushPromises()
    wrapper.getComponent(ComposerStub).vm.$emit('close')
    await flushPromises()

    expect(store.isComposerOpen).toBe(false)
    expect(store.composerState.quotePost).toBeUndefined()
    expect(wrapper.find('[data-testid="composer-stub"]').exists()).toBe(false)
  })

  it('confirms a post sent outside the social views with a toast', async () => {
    const wrapper = await mounted()
    const store = useActivityPubStore()
    store.openComposer({ quotePost: quoted, quoteAuthor: author })
    await flushPromises()
    wrapper.getComponent(ComposerStub).vm.$emit('posted', { id: 'new' })
    expect(toast.success).toHaveBeenCalledWith('activitypub.postPublished')

    toast.success.mockClear()
    route.path = '/social/home'
    wrapper.getComponent(ComposerStub).vm.$emit('posted', { id: 'new-2' })
    expect(toast.success).not.toHaveBeenCalled()
  })
})

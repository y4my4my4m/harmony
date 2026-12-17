/**
 * The app's composer window is a child of <body>, mounted on each open: after a modal already
 * open, which paints it in front on the shared modal layer and keeps it outside the subtree that
 * modal made inert.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRoute: () => ({ path: '/chat/server-1/channel-1' }),
}))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))

const ComposerStub = defineComponent({
  name: 'Composer',
  props: ['mode', 'type', 'isOpen', 'replyToPost', 'quotePost', 'quoteAuthor', 'initialContent', 'keepDraft'],
  emits: ['close', 'posted'],
  setup: () => () => h('div', { class: 'composer-overlay', 'data-testid': 'composer-stub' }),
})
vi.mock('../Composer.vue', () => ({ __esModule: true, default: ComposerStub }))

import ComposerHost from '../ComposerHost.vue'
import { useActivityPubStore } from '@/stores/useActivityPub'

let app: HTMLElement
let wrapper: VueWrapper
const opened: HTMLElement[] = []

/** A modal as UnifiedModal mounts one: a child of <body>, appended when it opens. */
function openModal(): HTMLElement {
  const modal = document.createElement('div')
  modal.className = 'modal-overlay'
  document.body.appendChild(modal)
  opened.push(modal)
  return modal
}
const composer = () => document.body.querySelector<HTMLElement>('[data-testid="composer-stub"]')
const isAfter = (a: Node, b: Node) => (b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

beforeEach(async () => {
  setActivePinia(createPinia())
  app = document.createElement('div')
  app.id = 'app'
  document.body.appendChild(app)
  wrapper = mount(ComposerHost, { attachTo: app })
  await flushPromises()
})

afterEach(() => {
  wrapper.unmount()
  app.remove()
  opened.splice(0).forEach((el) => el.remove())
})

describe('ComposerHost layer', () => {
  it('mounts the composer in <body>, outside the app root, after a modal opened before it', async () => {
    const search = openModal()
    useActivityPubStore().openComposer()
    await flushPromises()

    const el = composer()
    expect(el).not.toBeNull()
    expect(app.contains(el)).toBe(false)
    expect(isAfter(el!, search)).toBe(true)
  })

  it('mounts it again on the next open, after a modal opened in between', async () => {
    const store = useActivityPubStore()
    store.openComposer()
    await flushPromises()
    expect(composer()).not.toBeNull()
    store.closeComposer()
    await flushPromises()
    expect(composer()).toBeNull()

    const profile = openModal()
    store.openComposer()
    await flushPromises()
    expect(isAfter(composer()!, profile)).toBe(true)
  })

  it('a modal opened from the composer comes after it', async () => {
    useActivityPubStore().openComposer()
    await flushPromises()
    const picker = openModal()
    expect(isAfter(picker, composer()!)).toBe(true)
  })

  it('the composer overlay takes the modal layer of the design system', () => {
    const css = readFileSync(resolve(__dirname, '../Composer.vue'), 'utf8')
    const overlay = /\.composer-overlay \{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(overlay).toMatch(/z-index: var\(--z-modal-backdrop\);/)
    const tokens = readFileSync(resolve(__dirname, '../../../assets/design-system.css'), 'utf8')
    const layer = (name: string) => Number(new RegExp(`--z-${name}: (\\d+);`).exec(tokens)?.[1])
    // Its emoji and GIF picker is positioned at 1050 (usePopupPositioning).
    expect(layer('modal-backdrop')).toBeLessThan(1050)
    expect(tokens).toMatch(/\.modal-overlay \{[^}]*z-index: var\(--z-modal-backdrop\);/)
  })
})

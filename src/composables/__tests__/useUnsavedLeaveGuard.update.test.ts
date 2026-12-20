import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createRouter, createWebHistory, RouterView, type Router } from 'vue-router'
import { pushLayer, resetLayersForTests } from '@/utils/a11y/layers'
import { installOverlayHistory, OVERLAY_STATE_KEY } from '@/utils/overlayHistory'
import { useUnsavedLeaveGuard } from '@/composables/useUnsavedLeaveGuard'

// The view is reused for another item (/edit/:id): a switch with unsaved edits asks as a leave
// does, and the next item's edits ask again. A query change shows the same item and passes.

let router: Router
let wrapper: VueWrapper
let uninstall: () => void
let dirty = false
let asks = 0
let answer: ((discard: boolean) => void) | null = null

const nativeGo = window.history.go.bind(window.history)
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const path = () => router.currentRoute.value.fullPath
const overlayKey = () => (window.history.state as Record<string, unknown> | null)?.[OVERLAY_STATE_KEY]

function ask(): Promise<boolean> {
  asks++
  return new Promise((resolve) => {
    const close = (discard: boolean) => {
      remove()
      answer = null
      resolve(discard)
    }
    const remove = pushLayer({ kind: 'dialog', element: () => document.body, onEscape: () => close(false) })
    answer = close
  })
}

const Editor = defineComponent({
  setup() {
    useUnsavedLeaveGuard({ dirty: () => dirty, ask, params: ['id'] })
    return () => h('div')
  },
})

beforeEach(async () => {
  dirty = false
  asks = 0
  answer = null
  vi.spyOn(window.history, 'go').mockImplementation((delta?: number) => {
    setTimeout(() => nativeGo(delta), 0)
  })
  resetLayersForTests()
  router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/a', component: { render: () => null } },
      { path: '/edit/:id', component: Editor },
    ],
  })
  uninstall = installOverlayHistory(router, () => true)
  wrapper = mount(defineComponent({ render: () => h(RouterView) }), { global: { plugins: [router] } })
  await router.isReady()
  await router.push('/a')
  await router.push('/edit/one')
  await settle()
  dirty = true
})

afterEach(() => {
  wrapper.unmount()
  uninstall()
  router.options.history.destroy()
  resetLayersForTests()
  vi.restoreAllMocks()
})

describe('useUnsavedLeaveGuard, the view reused for another item', () => {
  it('a switch with unsaved edits asks; Cancel stays on the item', async () => {
    const pushed = router.push('/edit/two')
    await settle()
    expect(asks).toBe(1)
    expect(path()).toBe('/edit/one')
    answer!(false)
    await pushed
    await settle()
    expect(path()).toBe('/edit/one')
  })

  it('Discard switches, and the next item\'s edits ask again', async () => {
    const pushed = router.push('/edit/two')
    await settle()
    answer!(true)
    await pushed
    await settle()
    expect(path()).toBe('/edit/two')

    const again = router.push('/edit/three')
    await settle()
    expect(asks).toBe(2)
    expect(path()).toBe('/edit/two')
    answer!(true)
    await again
    await settle()
    expect(path()).toBe('/edit/three')
    expect(window.location.pathname).toBe('/edit/three')
    expect(overlayKey()).toBeUndefined()

    // The prompts left no entries behind: Back is the item before.
    dirty = false
    window.history.go(-1)
    await settle()
    expect(asks).toBe(2)
    expect(path()).toBe('/edit/two')
    expect(window.location.pathname).toBe('/edit/two')
  })

  it('Back to the previous item with unsaved edits asks on the view\'s own entry', async () => {
    const pushed = router.push('/edit/two')
    await settle()
    expect(asks).toBe(1)
    answer!(true)
    await pushed
    await settle()
    expect(path()).toBe('/edit/two')

    window.history.go(-1)
    await settle()
    expect(asks).toBe(2)
    expect(path()).toBe('/edit/two')
    answer!(true)
    await settle()
    expect(path()).toBe('/edit/one')
  })

  it('a query change and a switch without edits pass without asking', async () => {
    await router.push('/edit/one?section=roles')
    expect(path()).toBe('/edit/one?section=roles')
    dirty = false
    await router.push('/edit/two')
    expect(asks).toBe(0)
    expect(path()).toBe('/edit/two')
  })
})

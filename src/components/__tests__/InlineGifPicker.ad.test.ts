/**
 * KLIPY's ad in the /gif strip stays on screen while the strip magnifies: the magnification
 * draws no box for it and reports how far the spread row moves it, and the strip moves its own
 * ad by that much (its iframe reloads when cloned or reparented), leaving its place for the
 * magnification to measure.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'
import InlineGifDock, { type DockMedia } from '../InlineGifDock.vue'
import InlineGifPicker from '../InlineGifPicker.vue'

vi.mock('@/composables/useLayoutState', () => ({
  useLayoutState: () => ({ isMobile: ref(false) }),
}))

const gif = (i: number) => ({
  kind: 'gif' as const,
  id: `g${i}`,
  title: `gif ${i}`,
  media_formats: {
    gif: { url: `https://m.test/full/${i}.gif` },
    gifpreview: { url: `https://m.test/thumb/${i}.jpg` },
    mp4: { url: `https://m.test/full/${i}.mp4` },
    webm: { url: `https://m.test/full/${i}.webm` },
  },
})

vi.mock('@/services/gifProviderService', () => ({
  gifProvider: {
    trending: vi.fn(async () => ({
      items: [gif(0), { kind: 'ad', id: 'ad:0', content: '<p>ad</p>', width: 300, height: 88 }, gif(1)],
      page: 1,
      hasNext: false,
    })),
    search: vi.fn(async () => ({ items: [], page: 1, hasNext: false })),
  },
}))

const i18n = () => createI18n({ legacy: false, locale: 'en', messages: { en } })

/** An element whose box is fixed, in CSS px. */
function box(left: number, top: number, width: number, height: number, id?: string) {
  const el = document.createElement('div')
  if (id) el.setAttribute('data-dock-item', id)
  el.getBoundingClientRect = () =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect
  return el
}

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-reduce-motion')
})

describe('InlineGifDock and the ad', () => {
  const items: DockMedia[] = [
    { id: 'g0', kind: 'gif', thumb: 't0', full: 'f0' },
    { id: 'ad:0', kind: 'ad' },
    { id: 'g1', kind: 'gif', thumb: 't1', full: 'f1' },
    { id: 'g2', kind: 'gif', thumb: 't2', full: 'f2' },
    { id: 'g3', kind: 'gif', thumb: 't3', full: 'f3' },
  ]

  function mountDock() {
    // Reduced motion: full magnification on the first frame.
    document.documentElement.setAttribute('data-reduce-motion', 'true')
    // A strip scrolled so that neither end is in view: the spread row is not pulled back to one.
    const strip = document.createElement('div')
    strip.append(
      box(-90, 500, 88, 88, 'g0'),
      box(2, 500, 200, 88, 'ad:0'),
      box(206, 500, 88, 88, 'g1'),
      box(298, 500, 88, 88, 'g2'),
      box(390, 500, 88, 88, 'g3'),
    )
    document.body.append(strip)
    const bounds = box(0, 494, 400, 100)
    document.body.append(bounds)
    wrapper = mount(InlineGifDock, {
      props: { strip, bounds, items, state: null, tileListeners: {} },
      global: { plugins: [i18n()] },
    })
    return wrapper
  }

  const shifts = () => wrapper!.emitted('adShift') as [Record<string, number>, boolean][] | undefined

  it('draws no box for the ad and reports its move in the spread row', async () => {
    const dock = mountDock()
    await dock.setProps({ state: { mode: 'focus', x: null, focusId: 'g1' } })
    await nextTick()

    expect(document.querySelectorAll('.gif-dock-tile')).toHaveLength(4)
    expect(document.querySelectorAll('.gif-dock-slot')).toHaveLength(0)
    const [moved, eased] = shifts()!.at(-1)!
    expect(Object.keys(moved)).toEqual(['ad:0'])
    // The focus to its right grows leftwards; the ad keeps its gap to it.
    expect(moved['ad:0']).toBeLessThan(-50)
    const focus = document.querySelector('[data-dock-tile="g1"]') as HTMLElement
    const frameLeft = parseFloat((document.querySelector('[data-testid="gif-dock"]') as HTMLElement).style.left)
    expect(2 + moved['ad:0'] + 200 + 4).toBeCloseTo(frameLeft + parseFloat(focus.style.left), 3)
    expect(eased).toBe(false)
  })

  it('reports no move once the strip is back to rest', async () => {
    const dock = mountDock()
    await dock.setProps({ state: { mode: 'focus', x: null, focusId: 'g1' } })
    await nextTick()
    await dock.setProps({ state: null })
    await nextTick()
    expect(shifts()!.at(-1)).toEqual([{}, false])
  })
})

describe('InlineGifPicker and the ad', () => {
  it('moves the ad by the reported shift inside a box that keeps its place', async () => {
    wrapper = mount(InlineGifPicker, {
      props: { query: '' },
      attachTo: document.body,
      global: { plugins: [i18n()], stubs: { GifAdSlot: true } },
    })
    await flushPromises()

    const place = wrapper.find('.inline-gif-ad')
    expect(place.attributes('data-dock-item')).toBe('ad:0')
    const ad = () => place.find('gif-ad-slot-stub').element as HTMLElement
    expect(ad().style.transform).toBe('')

    wrapper.findComponent(InlineGifDock).vm.$emit('adShift', { 'ad:0': -42 }, true)
    await nextTick()
    expect(ad().style.transform).toBe('translateX(-42px)')
    expect(ad().style.transition).toBe('transform 0.14s ease-out')
    expect(place.element.getAttribute('style')).toBeNull()

    wrapper.findComponent(InlineGifDock).vm.$emit('adShift', {}, false)
    await nextTick()
    expect(ad().style.transform).toBe('')
  })
})

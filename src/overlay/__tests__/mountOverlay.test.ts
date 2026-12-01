/** The game overlay mounts once the locale's messages are in, so its first text is translated. */
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ release: () => {} }))

vi.mock('@/i18n', () => ({
  waitForInitialLocale: () => new Promise<void>((resolve) => { h.release = resolve }),
}))
vi.mock('../OverlayApp.vue', async () => {
  const { defineComponent, h: render } = await import('vue')
  return { default: defineComponent({ render: () => render('p', { class: 'overlay-root' }, 'mounted') }) }
})

import { mountOverlay } from '../mountOverlay'

afterEach(() => {
  document.body.innerHTML = ''
})

describe('mountOverlay', () => {
  it('waits for the initial locale before mounting', async () => {
    document.body.innerHTML = '<div id="app"></div>'
    const mounted = mountOverlay()
    await Promise.resolve()
    expect(document.querySelector('.overlay-root')).toBeNull()

    h.release()
    await mounted
    expect(document.querySelector('.overlay-root')?.textContent).toBe('mounted')
  })
})

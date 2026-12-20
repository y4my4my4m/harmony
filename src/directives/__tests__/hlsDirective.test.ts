/**
 * v-hls: an hls.js session per <video>, segments from the first play when lazy, one recovery of
 * a decode error, and the element handed back to its own sources on any other fatal error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref, withDirectives } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const instances: FakeHls[] = []
let supported = true

class FakeHls {
  static Events = { ERROR: 'hlsError' }
  static ErrorTypes = { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' }
  static isSupported = () => supported
  config: Record<string, unknown>
  source: string | null = null
  media: HTMLMediaElement | null = null
  loads = 0
  recoveries = 0
  destroyed = false
  handlers: Record<string, (event: string, data: unknown) => void> = {}
  constructor(config: Record<string, unknown>) {
    this.config = config
    instances.push(this)
  }
  on(event: string, handler: (event: string, data: unknown) => void) { this.handlers[event] = handler }
  loadSource(url: string) { this.source = url }
  attachMedia(media: HTMLMediaElement) { this.media = media }
  startLoad() { this.loads++ }
  recoverMediaError() { this.recoveries++ }
  destroy() { this.destroyed = true }
  error(type: string, fatal = true) { this.handlers['hlsError']?.('hlsError', { type, fatal }) }
}

vi.mock('hls.js', () => ({ default: FakeHls }))

import vHls, { type HlsBinding } from '../hlsDirective'

enableAutoUnmount(afterEach)

const A = 'https://tube.test/a/master.m3u8'
const B = 'https://tube.test/b/master.m3u8'

function player(binding: () => HlsBinding | null) {
  return mount(defineComponent({
    setup: () => () => withDirectives(h('video'), [[vHls, binding()]]),
  }))
}

beforeEach(() => {
  instances.length = 0
  supported = true
})

describe('v-hls', () => {
  it('plays the playlist through hls.js on the element', async () => {
    const w = player(() => ({ src: A }))
    await flushPromises()
    expect(instances).toHaveLength(1)
    expect(instances[0].source).toBe(A)
    expect(instances[0].media).toBe(w.element)
    expect(instances[0].config).toMatchObject({ autoStartLoad: true, capLevelToPlayerSize: true })
  })

  it('leaves an element without a playlist alone', async () => {
    player(() => ({ src: null }))
    player(() => null)
    await flushPromises()
    expect(instances).toHaveLength(0)
  })

  it('loads segments from the first play when lazy', async () => {
    const w = player(() => ({ src: A, lazy: true }))
    await flushPromises()
    expect(instances[0].config.autoStartLoad).toBe(false)
    expect(instances[0].loads).toBe(0)
    w.element.dispatchEvent(new Event('play'))
    w.element.dispatchEvent(new Event('play'))
    expect(instances[0].loads).toBe(1)
  })

  it('keeps its session across renders and replaces it for another playlist', async () => {
    const src = ref(A)
    const tick = ref(0)
    player(() => (void tick.value, { src: src.value }))
    await flushPromises()
    tick.value++
    await nextTick()
    await flushPromises()
    expect(instances).toHaveLength(1)
    src.value = B
    await nextTick()
    await flushPromises()
    expect(instances).toHaveLength(2)
    expect(instances[0].destroyed).toBe(true)
    expect(instances[1].source).toBe(B)
  })

  it('ends its session when the element unmounts', async () => {
    const w = player(() => ({ src: A }))
    await flushPromises()
    w.unmount()
    expect(instances[0].destroyed).toBe(true)
  })

  it('recovers one decode error, then hands the element back', async () => {
    const onFail = vi.fn()
    player(() => ({ src: A, onFail }))
    await flushPromises()
    instances[0].error('mediaError', false)
    instances[0].error('mediaError')
    expect(instances[0].recoveries).toBe(1)
    expect(onFail).not.toHaveBeenCalled()
    instances[0].error('mediaError')
    expect(instances[0].destroyed).toBe(true)
    expect(onFail).toHaveBeenCalledTimes(1)
  })

  it('hands the element back when the playlist fails to load', async () => {
    const onFail = vi.fn()
    player(() => ({ src: A, onFail }))
    await flushPromises()
    instances[0].error('networkError')
    expect(instances[0].recoveries).toBe(0)
    expect(instances[0].destroyed).toBe(true)
    expect(onFail).toHaveBeenCalledTimes(1)
  })

  it('hands the element back where MSE plays none of it', async () => {
    supported = false
    const onFail = vi.fn()
    player(() => ({ src: A, onFail }))
    await flushPromises()
    expect(instances).toHaveLength(0)
    expect(onFail).toHaveBeenCalledTimes(1)
  })
})

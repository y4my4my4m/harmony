/**
 * A video item with an HLS playlist (a PeerTube video) plays it in the viewer: through hls.js
 * where HLS is not native and MediaSource exists, segments at once (the viewer plays on
 * loadedmetadata); by the element where HLS is native; its file elsewhere and after hls.js fails.
 * The opener's `hls` reaches the item through MediaLightboxHost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const instances: FakeHls[] = []

class FakeHls {
  static Events = { ERROR: 'hlsError' }
  static ErrorTypes = { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' }
  static isSupported = () => true
  config: Record<string, unknown>
  source: string | null = null
  media: HTMLMediaElement | null = null
  destroyed = false
  handlers: Record<string, (event: string, data: unknown) => void> = {}
  constructor(config: Record<string, unknown>) {
    this.config = config
    instances.push(this)
  }
  on(event: string, handler: (event: string, data: unknown) => void) { this.handlers[event] = handler }
  loadSource(url: string) { this.source = url }
  attachMedia(media: HTMLMediaElement) { this.media = media }
  startLoad() {}
  recoverMediaError() {}
  destroy() { this.destroyed = true }
}

vi.mock('hls.js', () => ({ default: FakeHls }))

import MediaLightbox, { type LightboxItem } from '../MediaLightbox.vue'
import MediaLightboxHost from '../MediaLightboxHost.vue'
import { closeLightbox, openLightbox } from '@/composables/useLightbox'

enableAutoUnmount(afterEach)

const MP4 = 'https://tube.test/hls/v-720-fragmented.mp4'
const HLS = 'https://tube.test/hls/master.m3u8'
const ITEM: LightboxItem = { src: MP4, type: 'video', hls: HLS, poster: 'https://tube.test/thumb.jpg' }

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

function browser(ua: string, mse: boolean) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type: string) =>
    (type === 'application/vnd.apple.mpegurl' ? 'maybe' : '') as CanPlayTypeResult)
  if (mse) vi.stubGlobal('MediaSource', class {})
}

const viewer = () =>
  mount(MediaLightbox, {
    props: { visible: true, imgs: [ITEM], index: 0, 'onUpdate:index': () => {} },
    attachTo: document.body,
  })
const video = () => document.querySelector<HTMLVideoElement>('video.media-video')!

beforeEach(() => {
  document.body.innerHTML = ''
  instances.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  closeLightbox()
})

describe('MediaLightbox with an HLS playlist', () => {
  it('plays it through hls.js where HLS is not native', async () => {
    browser(CHROME, true)
    viewer()
    await flushPromises()
    expect(video().hasAttribute('src')).toBe(false)
    expect(instances).toHaveLength(1)
    expect(instances[0].source).toBe(HLS)
    expect(instances[0].media).toBe(video())
    expect(instances[0].config.autoStartLoad).toBe(true)
  })

  it('plays its file once hls.js fails', async () => {
    browser(CHROME, true)
    viewer()
    await flushPromises()
    instances[0].handlers.hlsError('hlsError', { type: 'networkError', fatal: true })
    await flushPromises()
    expect(video().getAttribute('src')).toBe(MP4)
    expect(instances).toHaveLength(1)
  })

  it('gives the element the playlist where HLS is native', async () => {
    browser(SAFARI, true)
    viewer()
    await flushPromises()
    expect(video().getAttribute('src')).toBe(HLS)
    expect(instances).toHaveLength(0)
  })

  it('plays its file where neither plays the playlist', async () => {
    browser(CHROME, false)
    viewer()
    await flushPromises()
    expect(video().getAttribute('src')).toBe(MP4)
    expect(instances).toHaveLength(0)
  })

  it('takes the playlist from openLightbox', async () => {
    browser(CHROME, true)
    mount(MediaLightboxHost, { attachTo: document.body })
    openLightbox([{ url: MP4, type: 'video', hls: HLS }])
    await flushPromises()
    expect(instances.map((hls) => hls.source)).toEqual([HLS])
  })
})

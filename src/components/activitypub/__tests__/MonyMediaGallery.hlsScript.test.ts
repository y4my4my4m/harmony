/**
 * Where HLS is not native but MediaSource exists (Chromium, Firefox), a video with an HLS
 * playlist plays it through hls.js (v-hls), with no <source> list: Chromium reads a fragmented
 * MP4 given by URL to its end before the first frame. The viewer gets the playlist beside the
 * file it downloads. A failed playlist falls back to the element's own sources; where HLS is
 * native the playlist is the first source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }),
}))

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

import MonyMediaGallery from '../MonyMediaGallery.vue'
import { galleryMedia } from '@/utils/postMedia'
import { closeLightbox, useLightbox } from '@/composables/useLightbox'

enableAutoUnmount(afterEach)

const HLS = 'https://tube.test/static/streaming-playlists/hls/v/master.m3u8'
const MP4 = 'https://tube.test/static/streaming-playlists/hls/v/v-720-fragmented.mp4'
const POSTER = 'https://tube.test/thumb.jpg'
const POST = 'https://tube.test/w/abc123'

/** A Framatube-shaped Video as stored: its 720p HLS file, then its playlist (videoObjectSources). */
const peertube = {
  type: 'Video', mediaType: 'video/mp4', url: MP4, preview_url: POSTER, duration: 3165,
  sources: [{ url: MP4, mediaType: 'video/mp4' }, { url: HLS, mediaType: 'application/x-mpegURL' }],
}
/** A PeerTube Video stored with its playlist alone. */
const hlsOnly = { type: 'Video', mediaType: 'application/x-mpegURL', url: HLS, preview_url: POSTER, duration: 113 }

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

function browser(ua: string, hls: boolean) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type: string) =>
    (type === 'application/vnd.apple.mpegurl' && hls ? 'maybe' : '') as CanPlayTypeResult)
}

const render = (rows: unknown[]) =>
  mount(MonyMediaGallery, {
    props: { mediaAttachments: galleryMedia({ media_attachments: rows }), postUrl: POST },
    global: { stubs: { Icon: true } },
    attachTo: document.body,
  })

beforeEach(() => {
  instances.length = 0
  vi.stubGlobal('MediaSource', class {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  closeLightbox()
})

describe('MonyMediaGallery with MSE and no native HLS', () => {
  it("plays a PeerTube video's playlist through hls.js, segments from the first play", async () => {
    browser(CHROME, true)
    const w = render([peertube])
    await flushPromises()
    const video = w.get('[data-testid="post-video"]')
    expect(video.attributes('src')).toBeUndefined()
    expect(video.findAll('source')).toHaveLength(0)
    expect(instances).toHaveLength(1)
    expect(instances[0].source).toBe(HLS)
    expect(instances[0].media).toBe(video.element)
    expect(instances[0].config.autoStartLoad).toBe(false)
  })

  it('plays a video stored with its playlist alone', async () => {
    browser(CHROME, true)
    const w = render([hlsOnly])
    await flushPromises()
    expect(w.findAll('[data-testid="post-video-link"]')).toHaveLength(0)
    expect(w.get('[data-testid="post-video"]').attributes('src')).toBeUndefined()
    expect(instances.map((hls) => hls.source)).toEqual([HLS])
  })

  it('gives the viewer the playlist beside the file it downloads', async () => {
    browser(CHROME, true)
    const w = render([peertube])
    await flushPromises()
    w.get('[data-testid="video-expand"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(useLightbox().request.value?.items).toEqual([
      { url: MP4, type: 'video', alt: 'activitypub.video', hls: HLS, poster: POSTER, loop: false, name: undefined },
    ])
  })

  it('falls back to its own sources when the playlist fails', async () => {
    browser(CHROME, true)
    const w = render([peertube])
    await flushPromises()
    instances[0].handlers.hlsError('hlsError', { type: 'networkError', fatal: true })
    await flushPromises()
    expect(instances[0].destroyed).toBe(true)
    const video = w.get('[data-testid="post-video"]')
    expect(video.findAll('source').map((s) => s.attributes('src'))).toEqual([MP4, HLS])
    expect(instances).toHaveLength(1)
  })

  it('shows the poster link when a video with its playlist alone fails', async () => {
    browser(CHROME, true)
    const w = render([hlsOnly])
    await flushPromises()
    instances[0].handlers.hlsError('hlsError', { type: 'networkError', fatal: true })
    await flushPromises()
    expect(w.findAll('[data-testid="post-video"]')).toHaveLength(0)
    expect(w.get('a[data-testid="post-video-link"]').attributes('href')).toBe(POST)
  })

  it('leaves a video without a playlist to its file', async () => {
    browser(CHROME, true)
    const w = render([{ type: 'Video', mediaType: 'video/mp4', url: 'https://tube.test/v.mp4' }])
    await flushPromises()
    expect(w.get('[data-testid="post-video"]').attributes('src')).toBe('https://tube.test/v.mp4')
    expect(instances).toHaveLength(0)
  })
})

describe('MonyMediaGallery where HLS is native', () => {
  it('lists the playlist first and leaves hls.js out', async () => {
    browser(SAFARI, true)
    const w = render([peertube])
    await flushPromises()
    const video = w.get('[data-testid="post-video"]')
    expect(video.findAll('source').map((s) => s.attributes('src'))).toEqual([HLS, MP4])
    expect(instances).toHaveLength(0)
  })
})

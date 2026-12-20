/**
 * A video whose only file is an HLS playlist (a PeerTube video with split audio) plays where HLS
 * is native (WebKit) or through hls.js (MonyMediaGallery.hlsScript.test.ts). Where neither plays
 * it (jsdom: no MediaSource), the tile is the poster, linked to the post, not a player.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }),
}))

import MonyMediaGallery from '../MonyMediaGallery.vue'
import { galleryMedia } from '@/utils/postMedia'

enableAutoUnmount(afterEach)

const HLS = 'https://tube.test/static/streaming-playlists/hls/v/master.m3u8'
const MP4 = 'https://tube.test/static/web-videos/v-720.mp4'
const POSTER = 'https://tube.test/thumb.jpg'
const POST = 'https://tube.test/w/abc123'

/** posts.media_attachments row of a PeerTube Video whose playlist keeps audio apart. */
const hlsOnly = { type: 'Video', mediaType: 'application/x-mpegURL', url: HLS, preview_url: POSTER, duration: 113 }

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

function browser(ua: string, hls: boolean) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type: string) =>
    (type === 'application/vnd.apple.mpegurl' && hls ? 'maybe' : '') as CanPlayTypeResult)
}

const render = (rows: unknown[], postUrl: string | null = POST) =>
  mount(MonyMediaGallery, {
    props: { mediaAttachments: galleryMedia({ media_attachments: rows }), postUrl },
    global: { stubs: { Icon: true } },
  })

afterEach(() => vi.restoreAllMocks())

describe('MonyMediaGallery with an HLS-only video', () => {
  it('shows the poster linked to the post where HLS plays neither natively nor through MSE', () => {
    browser(CHROME, true)
    const w = render([hlsOnly])
    expect(w.findAll('video')).toHaveLength(0)
    const link = w.get('a[data-testid="post-video-link"]')
    expect(link.attributes('href')).toBe(POST)
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('aria-label')).toBe('embeds.playOnSite:{"site":"tube.test"}')
    expect(link.get('img').attributes('src')).toBe(POSTER)
    expect(w.find('.media-download-overlay').exists()).toBe(false)
    // No controls: the ALT badge keeps its place at the bottom.
    expect(w.get('.media-item').classes()).not.toContain('media-item--player')
  })

  it('shows the poster without a link when the post names no page', () => {
    browser(CHROME, true)
    const w = render([hlsOnly], null)
    expect(w.findAll('video')).toHaveLength(0)
    expect(w.findAll('a[data-testid="post-video-link"]')).toHaveLength(0)
    expect(w.get('[data-testid="post-video-link"]').get('img').attributes('src')).toBe(POSTER)
  })

  it('plays the playlist where HLS is native', () => {
    browser(SAFARI, true)
    const w = render([hlsOnly])
    expect(w.findAll('[data-testid="post-video"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="post-video-link"]')).toHaveLength(0)
  })

  it('plays a video with an MP4 file beside its playlist everywhere', () => {
    browser(CHROME, false)
    const w = render([{ ...hlsOnly, mediaType: 'video/mp4', url: MP4, sources: [{ url: MP4, mediaType: 'video/mp4' }, { url: HLS, mediaType: 'application/x-mpegURL' }] }])
    expect(w.findAll('[data-testid="post-video"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="post-video-link"]')).toHaveLength(0)
  })
})

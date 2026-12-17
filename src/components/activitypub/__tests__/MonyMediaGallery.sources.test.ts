/**
 * A video with several files (a PeerTube video: an MP4 file, then its HLS playlist) is one
 * player whose <source> list is the files in order; the thumbnail is its poster and the
 * stated length reaches the player chrome.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'

// Partial: the import graph reaches @/i18n, which calls createI18n.
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))

import MonyMediaGallery from '../MonyMediaGallery.vue'
import VideoControls from '@/components/common/VideoControls.vue'
import { galleryMedia } from '@/utils/postMedia'

enableAutoUnmount(afterEach)

const stubs = { Icon: true }
const MP4 = 'https://tube.test/hls/v-720-fragmented.mp4'
const HLS = 'https://tube.test/hls/master.m3u8'
const POSTER = 'https://tube.test/thumb.jpg'

/** posts.media_attachments row of a stored PeerTube Video (extractMediaAttachments). */
const row = {
  type: 'Video',
  mediaType: 'video/mp4',
  url: MP4,
  description: null,
  width: 1280,
  height: 720,
  preview_url: POSTER,
  sources: [{ url: MP4, mediaType: 'video/mp4' }, { url: HLS, mediaType: 'application/x-mpegURL' }],
  duration: 113,
}

describe('MonyMediaGallery with a list of sources', () => {
  it('plays in place from the source list, in order, with the poster', () => {
    const media = galleryMedia({ media_attachments: [row] })
    expect(media).toMatchObject([{ type: 'video', url: MP4, sources: row.sources, preview_url: POSTER }])

    const wrapper = mount(MonyMediaGallery, { props: { mediaAttachments: media }, global: { stubs } })
    const video = wrapper.get('[data-testid="post-video"]')
    // `src` would be taken instead of the list.
    expect(video.attributes('src')).toBeUndefined()
    expect(video.attributes('poster')).toBe(POSTER)
    expect(video.attributes('aria-label')).toBe('activitypub.video')
    expect(wrapper.find('.alt-badge').exists()).toBe(false)
    expect(video.findAll('source').map((s) => [s.attributes('src'), s.attributes('type')])).toEqual([
      [MP4, 'video/mp4'],
      [HLS, 'application/x-mpegURL'],
    ])
    expect(wrapper.find('button.media-open').exists()).toBe(false)
  })

  it('gives the player chrome the stated length', () => {
    const wrapper = mount(MonyMediaGallery, {
      props: { mediaAttachments: galleryMedia({ media_attachments: [row] }) },
      global: { stubs },
    })
    expect(wrapper.getComponent(VideoControls).props('statedDuration')).toBe(113)
  })

  it('keeps src for a video with one file', () => {
    const single = { ...row, sources: undefined }
    const wrapper = mount(MonyMediaGallery, {
      props: { mediaAttachments: galleryMedia({ media_attachments: [single] }) },
      global: { stubs },
    })
    const video = wrapper.get('[data-testid="post-video"]')
    expect(video.attributes('src')).toBe(MP4)
    expect(video.findAll('source')).toHaveLength(1)
  })
})

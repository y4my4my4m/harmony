/**
 * MonyMediaGallery opens a post's media in the app's media viewer: the viewable items in
 * order, at the tile used, and a video played in place hands its player over.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'

// Partial: the import graph reaches @/i18n, which calls createI18n.
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
 
  useI18n: () => ({ t: (key: string, values?: Record<string, unknown>) => (values?.label ? `${key}:${values.label}` : key) }),
}))

import MonyMediaGallery from '../MonyMediaGallery.vue'
import { closeLightbox, useLightbox } from '@/composables/useLightbox'

enableAutoUnmount(afterEach)
afterEach(() => closeLightbox())

const stubs = { Icon: true }

describe('MonyMediaGallery and the media viewer', () => {
  it('opens the viewable media at the tile used', async () => {
    const media = [
      { id: '1', type: 'image', url: 'https://s/1.webp', description: 'A cat', filename: '1.webp' },
      { id: '2', type: 'audio', url: 'https://s/2.mp3' },
      { id: '3', type: 'gifv', url: 'https://s/3.mp4', preview_url: 'https://s/3.jpg' },
    ] as any
    const wrapper = mount(MonyMediaGallery, { props: { mediaAttachments: media }, global: { stubs } })
    const tiles = wrapper.findAll('button.media-open')
    expect(tiles).toHaveLength(2)
    await tiles[1].trigger('click')
    const request = useLightbox().request.value
    expect(request?.items).toEqual([
      { url: 'https://s/1.webp', type: 'image', alt: 'A cat', name: '1.webp' },
      { url: 'https://s/3.mp4', type: 'video', alt: 'activitypub.video', poster: 'https://s/3.jpg', loop: true, name: undefined },
    ])
    expect(request?.index).toBe(1)
  })

  it("hands a single video's player to the viewer", async () => {
    const wrapper = mount(MonyMediaGallery, {
      props: { mediaAttachments: [{ id: 'v', type: 'video', url: 'https://s/v.mp4', description: 'A dog' }] as any },
      global: { stubs },
      attachTo: document.body,
    })
    await nextTick()
    const video = wrapper.get('video').element as HTMLVideoElement
    wrapper.get('[data-testid="video-expand"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const request = useLightbox().request.value
    expect(request?.items).toEqual([{ url: 'https://s/v.mp4', type: 'video', alt: 'A dog', poster: undefined, loop: false, name: undefined }])
    expect(request?.options.origin).toBe(video)
  })

  it('gives a PeerTube video its caption tracks, storyboard and chapters, here and in the viewer', async () => {
    const storyboard = { url: 'https://tube.test/s.jpg', width: 1920, height: 1080, tileWidth: 192, tileHeight: 108, tileDuration: 1 }
    const wrapper = mount(MonyMediaGallery, {
      props: {
        mediaAttachments: [{
          id: 'p', type: 'video', url: 'https://tube.test/v.mp4', description: 'Tube',
          captions: [
            { lang: 'en', label: 'English', url: 'https://tube.test/en.vtt' },
            { lang: 'fr', label: 'French', url: 'https://tube.test/fr.vtt', auto: true },
            { lang: 'de', label: 'German', url: 'javascript:alert(1)' },
          ],
          storyboard,
          chapters_url: 'https://tube.test/videos/watch/p/chapters',
        }] as any,
      },
      global: { stubs },
      attachTo: document.body,
    })
    await nextTick()
    const video = wrapper.get('video')
    expect(video.attributes('crossorigin')).toBe('anonymous')
    expect(video.findAll('track').map((track) => [track.attributes('kind'), track.attributes('srclang'), track.attributes('label'), track.attributes('src')])).toEqual([
      ['subtitles', 'en', 'English', 'https://tube.test/en.vtt'],
      ['subtitles', 'fr', 'videoPlayer.captionAuto:French', 'https://tube.test/fr.vtt'],
    ])
    expect(wrapper.find('[data-testid="video-storyboard"]').exists()).toBe(true)

    wrapper.get('[data-testid="video-expand"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(useLightbox().request.value?.items[0]).toMatchObject({
      tracks: [
        { src: 'https://tube.test/en.vtt', lang: 'en', label: 'English' },
        { src: 'https://tube.test/fr.vtt', lang: 'fr', label: 'videoPlayer.captionAuto:French' },
      ],
      storyboard,
      chaptersUrl: 'https://tube.test/videos/watch/p/chapters',
    })
  })

  it('leaves a video without captions as it was: no tracks, not crossorigin', async () => {
    const wrapper = mount(MonyMediaGallery, {
      props: { mediaAttachments: [{ id: 'v', type: 'video', url: 'https://s/v.mp4' }] as any },
      global: { stubs },
    })
    expect(wrapper.get('video').attributes('crossorigin')).toBeUndefined()
    expect(wrapper.findAll('track')).toHaveLength(0)
    expect(wrapper.find('[data-testid="video-storyboard"]').exists()).toBe(false)
  })
})

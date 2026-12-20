import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, enableAutoUnmount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import VideoControls from '../VideoControls.vue'

enableAutoUnmount(afterEach)

// jsdom has no media pipeline: duration, paused and play()/pause() are stubbed per element.
function stubMedia(video: HTMLVideoElement, duration = 60) {
  let paused = true
  let time = 0
  Object.defineProperty(video, 'duration', { configurable: true, get: () => duration })
  Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
  Object.defineProperty(video, 'ended', { configurable: true, get: () => false })
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (v: number) => { time = v; video.dispatchEvent(new Event('timeupdate')) },
  })
  video.play = () => { paused = false; video.dispatchEvent(new Event('play')); return Promise.resolve() }
  video.pause = () => { paused = true; video.dispatchEvent(new Event('pause')) }
  return video
}

const Host = defineComponent({
  setup: () => () => h('div', { class: 'frame' }, [h('video', { src: 'clip.webm', controls: true }), h(VideoControls)]),
})

async function mountPlayer() {
  const wrapper = mount(Host, { attachTo: document.body })
  const frame = wrapper.element as HTMLElement
  const video = stubMedia(frame.querySelector('video')!)
  video.dispatchEvent(new Event('loadedmetadata'))
  await nextTick()
  return { wrapper, frame, video }
}

const playButton = (frame: HTMLElement) => frame.querySelector<HTMLButtonElement>('[data-testid="video-play"]')!
const seek = (frame: HTMLElement) => frame.querySelector<HTMLElement>('[data-testid="video-seek"]')!

beforeEach(() => localStorage.clear())

describe('VideoControls with a stated duration', () => {
  // Firefox reads a fragmented MP4 (a PeerTube HLS file) with duration Infinity.
  const mountWithStated = async (own: number, stated?: number) => {
    const StatedHost = defineComponent({
      setup: () => () => h('div', { class: 'frame' }, [h('video', { src: 'clip.mp4' }), h(VideoControls, { statedDuration: stated })]),
    })
    const wrapper = mount(StatedHost, { attachTo: document.body })
    const frame = wrapper.element as HTMLElement
    const video = stubMedia(frame.querySelector('video')!, own)
    video.dispatchEvent(new Event('loadedmetadata'))
    await nextTick()
    return { frame, video }
  }

  it('uses the stated length when the file states none, and seeks within it', async () => {
    const { frame, video } = await mountWithStated(Infinity, 113)
    expect(seek(frame).getAttribute('aria-valuemax')).toBe('113')
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: '5', bubbles: true }))
    expect(video.currentTime).toBe(56.5)
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(video.currentTime).toBe(113)
  })

  it("prefers the file's own duration", async () => {
    const { frame } = await mountWithStated(60, 113)
    expect(seek(frame).getAttribute('aria-valuemax')).toBe('60')
  })

  it('has no length without either', async () => {
    const { frame, video } = await mountWithStated(Infinity)
    expect(seek(frame).getAttribute('aria-valuemax')).toBe('0')
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: '5', bubbles: true }))
    expect(video.currentTime).toBe(0)
  })
})

describe('VideoControls', () => {
  it("takes over the host's video and drops its native controls", async () => {
    const { frame, video } = await mountPlayer()
    expect(video.controls).toBe(false)
    expect(frame.classList.contains('hv-host')).toBe(true)
    expect(seek(frame).getAttribute('aria-valuemax')).toBe('60')
  })

  it('plays and pauses from the play button', async () => {
    const { frame, video } = await mountPlayer()
    playButton(frame).click()
    await nextTick()
    expect(video.paused).toBe(false)
    expect(playButton(frame).getAttribute('aria-label')).toBe('videoPlayer.pause')
    playButton(frame).click()
    await nextTick()
    expect(video.paused).toBe(true)
    expect(playButton(frame).getAttribute('aria-label')).toBe('videoPlayer.play')
  })

  it('seeks from the keyboard and names the position', async () => {
    const { frame, video } = await mountPlayer()
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true }))
    await nextTick()
    expect(video.currentTime).toBe(15)
    expect(seek(frame).getAttribute('aria-valuetext')).toBe('videoPlayer.seekValue')
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: '5', bubbles: true }))
    expect(video.currentTime).toBe(30)
    seek(frame).dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(video.currentTime).toBe(0)
  })

  it('follows a video moved in place of its own (floating video re-dock)', async () => {
    const { frame, video } = await mountPlayer()
    const docked = stubMedia(document.createElement('video'), 90)
    docked.controls = true
    frame.replaceChild(docked, video)
    void docked.play()
    await nextTick()
    expect(docked.controls).toBe(false)
    expect(playButton(frame).getAttribute('aria-label')).toBe('videoPlayer.pause')
    expect(seek(frame).getAttribute('aria-valuemax')).toBe('90')
    playButton(frame).click()
    expect(docked.paused).toBe(true)
  })

  it('shows the fullscreen control only where fullscreen exists', async () => {
    const { frame } = await mountPlayer()
    expect(frame.querySelector('[data-testid="video-fullscreen"]')).toBeNull()
  })

  it('fills the screen with its host, or the target it is given', async () => {
    Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true })
    try {
      const { frame } = await mountPlayer()
      frame.requestFullscreen = vi.fn(async () => {}) as HTMLElement['requestFullscreen']
      frame.querySelector<HTMLButtonElement>('[data-testid="video-fullscreen"]')!.click()
      expect(frame.requestFullscreen).toHaveBeenCalled()

      const stage = document.createElement('div')
      stage.requestFullscreen = vi.fn(async () => {}) as HTMLElement['requestFullscreen']
      const Targeted = defineComponent({
        setup: () => () => h('div', { class: 'frame' }, [h('video', { src: 'clip.webm' }), h(VideoControls, { fullscreenTarget: () => stage })]),
      })
      const targeted = mount(Targeted, { attachTo: document.body })
      stubMedia(targeted.element.querySelector('video')!)
      await nextTick()
      targeted.element.querySelector<HTMLButtonElement>('[data-testid="video-fullscreen"]')!.click()
      expect(stage.requestFullscreen).toHaveBeenCalled()
    } finally {
      delete (document as unknown as Record<string, unknown>).fullscreenEnabled
    }
  })

  it('asks for the media viewer with its video when expandable', async () => {
    const { frame } = await mountPlayer()
    expect(frame.querySelector('[data-testid="video-expand"]')).toBeNull()
    const onExpand = vi.fn()
    const Expandable = defineComponent({
      setup: () => () => h('div', { class: 'frame' }, [h('video', { src: 'clip.webm' }), h(VideoControls, { expandable: true, onExpand })]),
    })
    const wrapper = mount(Expandable, { attachTo: document.body })
    const video = stubMedia(wrapper.element.querySelector('video')!)
    await nextTick()
    const expand = wrapper.element.querySelector<HTMLButtonElement>('[data-testid="video-expand"]')!
    expect(expand.getAttribute('aria-label')).toBe('videoPlayer.expand')
    expand.click()
    expect(onExpand).toHaveBeenCalledWith(video)
  })

  it('remembers the volume for the next player', async () => {
    const first = await mountPlayer()
    first.frame.querySelector<HTMLButtonElement>('[data-testid="video-mute"]')!.click()
    expect(first.video.muted).toBe(true)
    first.wrapper.unmount()
    const second = await mountPlayer()
    expect(second.video.muted).toBe(true)
  })
})

// Text tracks as a <video> with <track> children has them; happy-dom has none.
class FakeTrack extends EventTarget {
  mode: TextTrackMode = 'disabled'
  activeCues: Array<{ text: string }> = []
  constructor(public kind: string, public language: string, public label: string) { super() }
  speak(text: string | null) {
    this.activeCues = text === null ? [] : [{ text }]
    this.dispatchEvent(new Event('cuechange'))
  }
}

function fakeTrackList(tracks: FakeTrack[]) {
  const list = new EventTarget() as EventTarget & Record<number, FakeTrack> & { length: number; add(t: FakeTrack): void; remove(t: FakeTrack): void }
  const items = [...tracks]
  const sync = () => {
    for (let i = 0; i < 64; i++) delete list[i]
    items.forEach((t, i) => { list[i] = t })
  }
  Object.defineProperty(list, 'length', { get: () => items.length })
  list.add = (t) => { items.push(t); sync(); list.dispatchEvent(new Event('addtrack')) }
  list.remove = (t) => { items.splice(items.indexOf(t), 1); sync(); list.dispatchEvent(new Event('removetrack')) }
  sync()
  return list
}

describe('VideoControls captions', () => {
  const english = () => new FakeTrack('subtitles', 'en', 'English')
  const french = () => new FakeTrack('subtitles', 'fr', 'French (auto-generated)')

  async function mountWithTracks(tracks: FakeTrack[]) {
    const list = fakeTrackList(tracks)
    const TrackHost = defineComponent({
      setup: () => () => h('div', { class: 'frame' }, [
        h('video', {
          src: 'clip.mp4',
          onVnodeBeforeMount: (vnode: { el: HTMLVideoElement }) => {
            Object.defineProperty(vnode.el, 'textTracks', { configurable: true, value: list })
          },
        }),
        h(VideoControls),
      ]),
    })
    const wrapper = mount(TrackHost, { attachTo: document.body })
    const frame = wrapper.element as HTMLElement
    const video = stubMedia(frame.querySelector('video')!)
    video.dispatchEvent(new Event('loadedmetadata'))
    await nextTick()
    return { frame, video, list }
  }

  const ccButton = (frame: HTMLElement) => frame.querySelector<HTMLButtonElement>('[data-testid="video-captions"]')
  const menuItems = (frame: HTMLElement) => Array.from(frame.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
  const shownText = (frame: HTMLElement) => frame.querySelector('[data-testid="video-captions-text"]')!.textContent

  it('has no captions button without subtitle tracks', async () => {
    const { frame } = await mountWithTracks([new FakeTrack('metadata', 'en', 'chapters')])
    expect(ccButton(frame)).toBeNull()
  })

  it('lists Off and each track; a pick draws its cues and is remembered', async () => {
    const en = english()
    const fr = french()
    const { frame } = await mountWithTracks([en, fr])
    const button = ccButton(frame)!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    button.click()
    await nextTick()
    await nextTick()
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const items = menuItems(frame)
    expect(items.map((i) => i.textContent)).toEqual(['videoPlayer.captionsOff', 'English', 'French (auto-generated)'])
    expect(items[0].getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(items[0])

    items[1].click()
    await nextTick()
    expect(en.mode).toBe('hidden')
    expect(fr.mode).toBe('disabled')
    expect(button.classList.contains('hv-btn--on')).toBe(true)
    expect(frame.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(JSON.parse(localStorage.getItem('harmony:video-captions')!)).toEqual({ lang: 'en' })

    en.speak('Hello\nthere')
    expect(shownText(frame)).toBe('Hello\nthere')
    en.speak(null)
    expect(shownText(frame)).toBe('')
  })

  it('turns on the language picked last, and stays off after Off', async () => {
    localStorage.setItem('harmony:video-captions', JSON.stringify({ lang: 'fr' }))
    const fr = french()
    const { frame } = await mountWithTracks([english(), fr])
    expect(fr.mode).toBe('hidden')
    expect(ccButton(frame)!.classList.contains('hv-btn--on')).toBe(true)

    localStorage.setItem('harmony:video-captions', JSON.stringify({ lang: null }))
    const other = french()
    await mountWithTracks([other])
    expect(other.mode).toBe('disabled')
  })

  it('toggles with C: the app language, then off', async () => {
    const en = english()
    const { frame } = await mountWithTracks([french(), en])
    const root = frame.querySelector<HTMLElement>('[data-testid="video-controls"]')!
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }))
    await nextTick()
    expect(en.mode).toBe('hidden')
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }))
    await nextTick()
    expect(en.mode).toBe('disabled')
    expect(ccButton(frame)!.classList.contains('hv-btn--on')).toBe(false)
  })

  it('moves through the menu with arrows and closes on Escape without picking', async () => {
    const en = english()
    const { frame } = await mountWithTracks([en, french()])
    ccButton(frame)!.click()
    await nextTick()
    await nextTick()
    const menu = frame.querySelector<HTMLElement>('[role="menu"]')!
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(menuItems(frame)[1])
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(menuItems(frame)[2])
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(menuItems(frame)[0])
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(frame.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(ccButton(frame))
    expect(en.mode).toBe('disabled')
  })

  it('lets the browser draw the track in picture in picture', async () => {
    localStorage.setItem('harmony:video-captions', JSON.stringify({ lang: 'en' }))
    const en = english()
    const { frame, video } = await mountWithTracks([en])
    en.speak('Hi')
    expect(shownText(frame)).toBe('Hi')
    video.dispatchEvent(new Event('enterpictureinpicture'))
    expect(en.mode).toBe('showing')
    expect(shownText(frame)).toBe('')
    video.dispatchEvent(new Event('leavepictureinpicture'))
    expect(en.mode).toBe('hidden')
    expect(shownText(frame)).toBe('Hi')
  })

  it('follows tracks added and removed, and closes the menu when none is left', async () => {
    const en = english()
    const { frame, list } = await mountWithTracks([])
    expect(ccButton(frame)).toBeNull()
    list.add(en)
    await nextTick()
    ccButton(frame)!.click()
    await nextTick()
    menuItems(frame)[1].click()
    await nextTick()
    expect(en.mode).toBe('hidden')
    ccButton(frame)!.click()
    await nextTick()
    list.remove(en)
    await nextTick()
    expect(ccButton(frame)).toBeNull()
    expect(frame.querySelector('[role="menu"]')).toBeNull()
    expect(en.mode).toBe('disabled')
  })
})

describe('VideoControls storyboard and chapters', () => {
  const STORYBOARD = { url: 'https://tube.test/s.jpg', width: 1920, height: 1080, tileWidth: 192, tileHeight: 108, tileDuration: 1 }
  const CHAPTERS = 'https://tube.test/videos/watch/1/chapters'

  afterEach(() => vi.unstubAllGlobals())

  async function mountWith(props: Record<string, unknown>) {
    const PropsHost = defineComponent({
      setup: () => () => h('div', { class: 'frame' }, [h('video', { src: 'clip.mp4' }), h(VideoControls, props)]),
    })
    const wrapper = mount(PropsHost, { attachTo: document.body })
    const frame = wrapper.element as HTMLElement
    const video = stubMedia(frame.querySelector('video')!, 60)
    video.dispatchEvent(new Event('loadedmetadata'))
    await nextTick()
    const bar = seek(frame)
    bar.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10, right: 100, bottom: 10, x: 0, y: 0, toJSON: () => ({}) })
    return { frame, video, bar }
  }

  const hover = (bar: HTMLElement, clientX: number) =>
    bar.dispatchEvent(new PointerEvent('pointermove', { clientX, pointerType: 'mouse', bubbles: true }))

  it('shows the tile of the hovered time, scaled to the frame', async () => {
    const { frame, bar } = await mountWith({ storyboard: STORYBOARD })
    const tile = frame.querySelector<HTMLElement>('[data-testid="video-storyboard"]')!
    Object.defineProperty(tile, 'offsetWidth', { configurable: true, value: 96 })
    hover(bar, 50)
    expect(tile.style.backgroundImage).toContain('https://tube.test/s.jpg')
    expect(tile.style.backgroundSize).toBe('960px 540px')
    // 30 s of 60: tile 30, row 3, column 0, at half size.
    expect(tile.style.backgroundPosition).toBe('0px -162px')
    // 33 s: tile 33, row 3, column 3.
    hover(bar, 55)
    expect(tile.style.backgroundPosition).toBe('-288px -162px')
  })

  it('has no frame without a storyboard', async () => {
    const { frame } = await mountWith({})
    expect(frame.querySelector('[data-testid="video-storyboard"]')).toBeNull()
  })

  it('reads chapters on the first play: marks on the bar, names in the tip and the position', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ hasPart: [
        { name: 'Intro', startOffset: 0, endOffset: 15 },
        { name: 'Middle', startOffset: 15, endOffset: 45 },
        { name: 'End', startOffset: 45, endOffset: 60 },
      ] }),
    })
    vi.stubGlobal('fetch', fetch)
    const { frame, video, bar } = await mountWith({ chaptersUrl: `${CHAPTERS}?play` })
    expect(fetch).not.toHaveBeenCalled()
    await video.play()
    await vi.waitFor(() => expect(frame.querySelectorAll('[data-testid="video-chapter-mark"]')).toHaveLength(2))
    const marks = Array.from(frame.querySelectorAll<HTMLElement>('[data-testid="video-chapter-mark"]'))
    expect(marks.map((m) => m.style.left)).toEqual(['25%', '75%'])
    hover(bar, 50)
    expect(frame.querySelector('[data-testid="video-tip-chapter"]')!.textContent).toBe('Middle')
    hover(bar, 10)
    expect(frame.querySelector('[data-testid="video-tip-chapter"]')!.textContent).toBe('Intro')
    expect(bar.getAttribute('aria-valuetext')).toBe('videoPlayer.seekValueChapter')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('reads chapters when the seek bar is first pointed at', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ hasPart: [{ name: 'Only', startOffset: 30 }] }) })
    vi.stubGlobal('fetch', fetch)
    const { frame, bar } = await mountWith({ chaptersUrl: `${CHAPTERS}?hover` })
    bar.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
    await vi.waitFor(() => expect(frame.querySelectorAll('[data-testid="video-chapter-mark"]')).toHaveLength(1))
    hover(bar, 20)
    expect(frame.querySelector('[data-testid="video-tip-chapter"]')!.textContent).toBe('')
  })
})

import type { Directive } from 'vue'
import type Hls from 'hls.js'

/**
 * `v-hls="{ src, lazy, onFail }"` on a <video>: plays the HLS playlist `src` through hls.js.
 * `src` null leaves the element to its own `src` and <source> children.
 *
 * `lazy`: the playlist is read at once, segments from the first play on (preload="metadata").
 * `onFail`: hls.js cannot play it (no MSE support for its codecs, the playlist or a segment
 * failed past hls.js's retries); the element is detached, emptied, and reads its own sources
 * once the caller renders them.
 */
export interface HlsBinding {
  src: string | null
  lazy?: boolean
  onFail?: () => void
}

interface Session {
  src: string
  stop: () => void
}

const sessions = new WeakMap<HTMLVideoElement, Session>()

let hlsClass: Promise<typeof Hls> | null = null
const loadHls = () => (hlsClass ??= import('hls.js').then((m) => m.default))

function start(video: HTMLVideoElement, binding: HlsBinding & { src: string }): void {
  let hls: Hls | null = null
  let stopped = false
  let recovered = false

  const onPlay = () => hls?.startLoad()
  const stop = () => {
    stopped = true
    video.removeEventListener('play', onPlay)
    // destroy() detaches: removes the element's blob: src and reloads it empty.
    hls?.destroy()
    hls = null
  }
  const fail = () => {
    if (stopped) return
    stop()
    sessions.delete(video)
    binding.onFail?.()
  }
  sessions.set(video, { src: binding.src, stop })

  loadHls().then((HlsClass) => {
    if (stopped) return
    if (!HlsClass.isSupported()) return fail()
    hls = new HlsClass({ autoStartLoad: !binding.lazy, capLevelToPlayerSize: true, enableWorker: false })
    hls.on(HlsClass.Events.ERROR, (_event, data) => {
      if (!data.fatal) return
      // One recovery of a decode error, as hls.js documents; anything else ends the session.
      if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR && !recovered) {
        recovered = true
        hls?.recoverMediaError()
        return
      }
      fail()
    })
    hls.loadSource(binding.src)
    hls.attachMedia(video)
    if (binding.lazy) {
      if (video.paused) video.addEventListener('play', onPlay, { once: true })
      else hls.startLoad()
    }
  }, fail)
}

function stopAt(video: HTMLVideoElement): void {
  sessions.get(video)?.stop()
  sessions.delete(video)
}

const hlsDirective: Directive<HTMLVideoElement, HlsBinding | null | undefined> = {
  mounted(video, { value }) {
    if (value?.src) start(video, value as HlsBinding & { src: string })
  },
  updated(video, { value }) {
    const session = sessions.get(video)
    if (session && session.src === value?.src) return
    stopAt(video)
    if (value?.src) start(video, value as HlsBinding & { src: string })
  },
  beforeUnmount(video) {
    stopAt(video)
  },
}

export default hlsDirective

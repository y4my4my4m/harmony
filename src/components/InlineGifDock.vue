<template>
  <Teleport to="body">
    <div
      v-if="frame && boxes"
      class="gif-dock"
      :class="{ collapsing: !state, still: reducedMotion }"
      :style="{
        left: `${frame.left}px`,
        top: `${frame.top}px`,
        width: `${frame.width}px`,
        height: `${frame.height}px`,
      }"
      data-testid="gif-dock"
      aria-hidden="true"
    >
      <template v-for="(entry, i) in rendered" :key="entry.item.id">
        <div
          v-if="entry.item.kind === 'gif'"
          class="gif-dock-tile"
          :class="{ focus: i === focusRendered, keyboard: i === focusRendered && keyboard }"
          :style="entry.style"
          :data-dock-tile="entry.item.id"
          v-bind="tileListeners"
          @click="emit('select', entry.item.id)"
          @wheel="emit('wheel', $event)"
        >
          <img
            v-if="!(i === focusRendered && fadedFor === entry.item.id)"
            class="gif-dock-media"
            :src="entry.item.thumb"
            alt=""
            draggable="false"
          >
          <template v-if="i === focusRendered && fullFor === entry.item.id">
            <video
              v-if="entry.item.video"
              class="gif-dock-media gif-dock-full"
              :class="{ shown: loadedFor === entry.item.id }"
              :src="entry.item.full"
              autoplay
              loop
              playsinline
              :muted="audioFor !== entry.item.id"
              @loadeddata="onFullLoaded(entry.item.id, $event)"
            ></video>
            <img
              v-else
              class="gif-dock-media gif-dock-full"
              :class="{ shown: loadedFor === entry.item.id }"
              :src="entry.item.full"
              alt=""
              draggable="false"
              @load="onFullLoaded(entry.item.id, $event)"
            >
            <button
              v-if="entry.item.video"
              type="button"
              class="gif-dock-audio"
              tabindex="-1"
              :title="audioFor === entry.item.id ? $t('gif.clipMute') : $t('gif.clipUnmute')"
              @click.stop="audioFor = audioFor === entry.item.id ? null : entry.item.id"
            >
              <svg v-if="audioFor === entry.item.id" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
              <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
            </button>
          </template>
        </div>
        <span v-else-if="entry.item.kind === 'attribution'" class="gif-dock-slot gif-dock-attribution" :style="entry.style">KLIPY</span>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { styleRect, styleViewport, type StyleRect } from '@/utils/appZoom'
import { DOCK_FULL_PX, dockLayout, type DockBox, type DockItem, type DockLayout } from '@/utils/gifDock'
import type { GifDockState } from '@/composables/useGifDock'

export interface DockMedia {
  id: string
  kind: 'gif' | 'ad' | 'attribution'
  /** Thumbnail the strip already shows. */
  thumb?: string
  /** Largest rendition the proxy sends: the `gif` format, the mp4 for clips. */
  full?: string
  video?: boolean
}

const props = defineProps<{
  /** The strip; each item's element carries data-dock-item with its id. */
  strip: HTMLElement | null
  /** The results area; the magnification is clipped to its sides. */
  bounds: HTMLElement | null
  items: DockMedia[]
  state: GifDockState | null
  tileListeners: Record<string, (event: never) => void>
}>()

const emit = defineEmits<{
  (e: 'select', id: string): void
  (e: 'wheel', event: WheelEvent): void
  /** True from the first magnified frame until the strip is back to rest. */
  (e: 'active', active: boolean): void
  /**
   * Horizontal move of each ad from its place in the strip to its place in the spread row, CSS px,
   * every frame the row moves. Empty at rest. The strip's own ad moves: its iframe reloads when
   * cloned or reparented.
   */
  (e: 'adShift', shifts: Record<string, number>): void
}>()

/**
 * Rest on a result before its full rendition loads. The full rendition is another file that
 * starts at its first frame over the still preview; a sweep along the strip swaps none.
 */
const FULL_DWELL_MS = 300
/** Fade of a loaded full rendition over the preview, which goes once it ends. */
const FULL_FADE_MS = 180
/**
 * Time constant of the row's motion, ms. Every frame each box moves the same fraction of the way
 * to the row laid out for the pointer (or the keyboard or long-press focus), so the row shown is
 * a blend of two gapless rows and has no gap itself. CSS transitions per box property, restarted
 * by every move, let sizes and positions drift apart: holes and overlaps of up to 170px in a sweep.
 */
const MOTION_TAU_MS = 32
/** Closer than this, px, the row has arrived. */
const ARRIVED_PX = 0.25
/** Room kept between the magnified tiles and the viewport's top edge. */
const TOP_MARGIN_PX = 8
/** Room kept between the magnified tiles and the window's side edges. */
const VIEW_MARGIN_PX = 8
/** Results this far beyond the strip's sides are laid out, for the ones the spread pulls in. */
const CULL_MARGIN_PX = 320

const reducedMotion = ref(false)
const shown = shallowRef<GifDockState | null>(null)
/** The row as drawn, item for item; null at rest. */
const shownBoxes = shallowRef<DockBox[] | null>(null)
const rects = shallowRef<Map<string, StyleRect>>(new Map())
const boundsRect = shallowRef<StyleRect | null>(null)
const aspects = new Map<string, number>()
const aspectVersion = ref(0)
const fullFor = ref<string | null>(null)
/** The focus whose full rendition has loaded, and fades in. */
const loadedFor = ref<string | null>(null)
/** The focus whose full rendition has faded in; its preview is dropped so transparent media shows once. */
const fadedFor = ref<string | null>(null)
const audioFor = ref<string | null>(null)

let dwellTimer: ReturnType<typeof setTimeout> | null = null
let fadeTimer: ReturnType<typeof setTimeout> | null = null
let raf = 0
let motionRaf = 0
let lastStep = 0

const keyboard = computed(() => shown.value?.mode === 'focus')

function readReducedMotion(): boolean {
  if (typeof window === 'undefined') return true
  return (
    document.documentElement.getAttribute('data-reduce-motion') === 'true' ||
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
}

/** Width / height of what a strip item shows, from its loaded thumbnail; null before it loads. */
function mediaAspect(el: Element): number | null {
  const video = el.querySelector('video')
  if (video && video.videoWidth > 0 && video.videoHeight > 0) return video.videoWidth / video.videoHeight
  const img = el.querySelector('img')
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) return img.naturalWidth / img.naturalHeight
  return null
}

function measure() {
  raf = 0
  const strip = props.strip
  if (!strip || !strip.isConnected) return
  const next = new Map<string, StyleRect>()
  strip.querySelectorAll<HTMLElement>('[data-dock-item]').forEach((el) => {
    const id = el.getAttribute('data-dock-item')!
    next.set(id, styleRect(el))
    if (!aspects.has(id)) {
      const a = mediaAspect(el)
      if (a !== null) aspects.set(id, a)
    }
  })
  rects.value = next
  boundsRect.value = props.bounds?.isConnected ? styleRect(props.bounds) : styleRect(strip)
}

function scheduleMeasure() {
  if (!raf) raf = requestAnimationFrame(measure)
}

let listening: HTMLElement | null | false = false
function listen(on: boolean) {
  if (on === (listening !== false) || typeof window === 'undefined') return
  const method = on ? 'addEventListener' : 'removeEventListener'
  window[method]('scroll', scheduleMeasure, { capture: true, passive: true } as AddEventListenerOptions)
  window[method]('resize', scheduleMeasure)
  // A thumbnail that loads after the row opened gives its result's aspect.
  const strip = on ? props.strip : listening || null
  strip?.[method]('load', scheduleMeasure, true)
  strip?.[method]('loadeddata', scheduleMeasure, true)
  listening = on ? strip : false
}

/** Strip items with a measured box, in strip order. */
const laidOut = computed(() => {
  void aspectVersion.value
  const out: { item: DockMedia; dock: DockItem; rect: StyleRect }[] = []
  for (const item of props.items) {
    const rect = rects.value.get(item.id)
    if (!rect) continue
    out.push({
      item,
      rect,
      dock: { left: rect.left, width: rect.width, aspect: aspects.get(item.id) ?? 1, magnify: item.kind === 'gif' },
    })
  }
  return out
})

const baseTile = computed(() => laidOut.value.find((e) => e.item.kind === 'gif')?.rect ?? null)

/**
 * The overlay's box, which clips the magnified row. Horizontally it is the results area, widened
 * to the window's edge (less VIEW_MARGIN_PX) on a side where the strip ends in view: the row
 * spreads past the area there, as nothing of the strip is hidden on that side. A side where
 * results are scrolled out clips at the area's edge.
 */
const frame = computed(() => {
  const tile = baseTile.value
  const b = boundsRect.value
  const all = laidOut.value
  if (!tile || !b || !all.length) return null
  const bottom = tile.top + tile.height
  // The full box keeps its shape when the room above the strip is short.
  const fullHeight = Math.max(tile.height, Math.min(DOCK_FULL_PX.height, bottom - TOP_MARGIN_PX))
  const full = { width: (DOCK_FULL_PX.width * fullHeight) / DOCK_FULL_PX.height, height: fullHeight }
  const top = bottom - fullHeight - TOP_MARGIN_PX / 2
  const first = all[0].rect
  const last = all[all.length - 1].rect
  const view = styleViewport(props.strip)
  const left = first.left >= b.left - 0.5 ? Math.min(b.left, VIEW_MARGIN_PX) : b.left
  const right = last.left + last.width <= b.left + b.width + 0.5 ? Math.max(b.left + b.width, view.width - VIEW_MARGIN_PX) : b.left + b.width
  return { left, width: right - left, top, height: Math.max(b.top + b.height, bottom) - top, bottom, full }
})

/** The keyboard or long-press focus, index in `laidOut`; -1 under a pointer or when absent. */
const heldIndex = computed(() => {
  const id = shown.value?.focusId
  return id ? laidOut.value.findIndex((e) => e.item.id === id) : -1
})

/**
 * The row the motion heads for: magnified around the pointer or the held focus while the dock
 * is asked for, the strip at rest once it is not.
 */
const target = computed<DockLayout | null>(() => {
  const s = shown.value
  const f = frame.value
  const tile = baseTile.value
  if (!s || !f || !tile) return null
  let at: { x: number } | { focus: number }
  if (s.focusId) {
    if (heldIndex.value < 0) return null
    at = { focus: heldIndex.value }
  } else if (s.x !== null) {
    at = { x: s.x }
  } else {
    return null
  }
  const result = dockLayout(laidOut.value.map((e) => e.dock), at, {
    base: tile.height,
    full: f.full,
    room: { left: f.left, right: f.left + f.width },
    amount: props.state ? 1 : 0,
  })
  return result.focus < 0 ? null : result
})

const boxes = computed<DockBox[] | null>(() => shownBoxes.value)

/** The held focus, else the magnifiable box under the pointer as drawn, else the nearest. */
const focusIndex = computed(() => {
  if (heldIndex.value >= 0) return heldIndex.value
  const all = boxes.value
  const x = shown.value?.x
  if (!all || x === null || x === undefined) return -1
  let best = -1
  let bestDistance = Infinity
  all.forEach((b, i) => {
    if (!laidOut.value[i]?.dock.magnify) return
    const distance = x < b.left ? b.left - x : x > b.left + b.width ? x - b.left - b.width : 0
    if (distance < bestDistance) {
      best = i
      bestDistance = distance
    }
  })
  return best
})

const rendered = computed(() => {
  const f = frame.value
  const all = boxes.value
  if (!f || !all) return []
  const out: { item: DockMedia; style: Record<string, string>; index: number }[] = []
  laidOut.value.forEach((e, index) => {
    const b = all[index]
    if (b.left + b.width < f.left - CULL_MARGIN_PX || b.left > f.left + f.width + CULL_MARGIN_PX) return
    const height = e.item.kind === 'gif' ? b.height : e.rect.height
    const bottom = e.item.kind === 'gif' ? f.bottom : e.rect.top + e.rect.height
    out.push({
      item: e.item,
      index,
      style: {
        left: `${b.left - f.left}px`,
        top: `${bottom - height - f.top}px`,
        width: `${b.width}px`,
        height: `${height}px`,
        zIndex: String(Math.round(b.height)),
      },
    })
  })
  return out
})

const adShifts = computed<Record<string, number>>(() => {
  const all = boxes.value
  const out: Record<string, number> = {}
  if (!all) return out
  laidOut.value.forEach((e, index) => {
    if (e.item.kind === 'ad') out[e.item.id] = all[index].left - e.rect.left
  })
  return out
})

watch(adShifts, (shifts) => emit('adShift', shifts))

/** Position of the focus within `rendered`. */
const focusRendered = computed(() => rendered.value.findIndex((r) => r.index === focusIndex.value))

const focusId = computed(() => (focusIndex.value >= 0 ? laidOut.value[focusIndex.value]?.item.id ?? null : null))

watch(focusId, (id) => {
  if (dwellTimer) clearTimeout(dwellTimer)
  dwellTimer = null
  if (fullFor.value !== id) fullFor.value = null
  if (loadedFor.value !== id) {
    loadedFor.value = null
    if (fadeTimer) clearTimeout(fadeTimer)
    fadeTimer = null
  }
  if (fadedFor.value !== id) fadedFor.value = null
  if (audioFor.value !== id) audioFor.value = null
  if (!id) return
  dwellTimer = setTimeout(() => {
    dwellTimer = null
    fullFor.value = id
  }, FULL_DWELL_MS)
})

function onFullLoaded(id: string, event: Event) {
  const el = event.target as HTMLImageElement | HTMLVideoElement
  const w = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth
  const h = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight
  loadedFor.value = id
  if (fadeTimer) clearTimeout(fadeTimer)
  if (reducedMotion.value) fadedFor.value = id
  else {
    fadeTimer = setTimeout(() => {
      fadeTimer = null
      if (loadedFor.value === id) fadedFor.value = id
    }, FULL_FADE_MS)
  }
  if (w > 0 && h > 0 && Math.abs(w / h - (aspects.get(id) ?? 1)) > 0.01) {
    aspects.set(id, w / h)
    aspectVersion.value++
  }
}

function finish() {
  shown.value = null
  shownBoxes.value = null
  fullFor.value = null
  loadedFor.value = null
  fadedFor.value = null
  audioFor.value = null
  listen(false)
  emit('active', false)
}

/** One frame of motion: every box the same fraction of the way to the target; a row back at rest goes. */
function step(now: number) {
  motionRaf = 0
  const goal = target.value
  if (!goal) {
    lastStep = 0
    if (!props.state && shown.value) finish()
    return
  }
  const dt = lastStep ? Math.min(64, now - lastStep) : 16
  lastStep = now
  const from = shownBoxes.value
  let arrived = true
  if (!from || from.length !== goal.boxes.length || reducedMotion.value) {
    shownBoxes.value = goal.boxes
  } else {
    const k = 1 - Math.exp(-dt / MOTION_TAU_MS)
    const next = from.map((b, i) => {
      const g = goal.boxes[i]
      const box = { left: b.left + (g.left - b.left) * k, width: b.width + (g.width - b.width) * k, height: b.height + (g.height - b.height) * k }
      if (Math.abs(g.left - box.left) > ARRIVED_PX || Math.abs(g.width - box.width) > ARRIVED_PX || Math.abs(g.height - box.height) > ARRIVED_PX) arrived = false
      return box
    })
    shownBoxes.value = arrived ? goal.boxes : next
  }
  if (!arrived) {
    motionRaf = requestAnimationFrame(step)
    return
  }
  lastStep = 0
  if (!props.state) finish()
}

function animate() {
  if (!motionRaf) motionRaf = requestAnimationFrame(step)
}

watch(target, () => {
  if (shown.value) animate()
})

watch(
  () => props.state,
  (next) => {
    if (next) {
      const starting = !shown.value
      shown.value = next
      if (starting) {
        reducedMotion.value = readReducedMotion()
        measure()
        listen(true)
        emit('active', true)
        // The row grows from the strip as it is.
        const tile = baseTile.value
        shownBoxes.value = tile ? laidOut.value.map((e) => ({ left: e.rect.left, width: e.rect.width, height: tile.height })) : null
        if (reducedMotion.value) shownBoxes.value = target.value?.boxes ?? shownBoxes.value
      }
      animate()
      return
    }
    if (!shown.value) return
    if (reducedMotion.value) {
      finish()
      return
    }
    animate()
  },
)

watch(() => props.items, () => {
  if (shown.value) scheduleMeasure()
})

onBeforeUnmount(() => {
  listen(false)
  if (raf) cancelAnimationFrame(raf)
  if (motionRaf) cancelAnimationFrame(motionRaf)
  if (dwellTimer) clearTimeout(dwellTimer)
  if (fadeTimer) clearTimeout(fadeTimer)
  if (shown.value) emit('active', false)
})
</script>

<style scoped>
.gif-dock {
  position: fixed;
  z-index: 10010;
  overflow: hidden;
  pointer-events: none;
}

.gif-dock-tile,
.gif-dock-slot {
  position: absolute;
  box-sizing: border-box;
  border-radius: 4px;
  overflow: hidden;
}

.gif-dock-tile {
  pointer-events: auto;
  cursor: pointer;
  background: #000;
}

.gif-dock.collapsing .gif-dock-tile {
  pointer-events: none;
}

.gif-dock-tile.focus {
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}

/* Over the media, which covers the tile's own outline. */
.gif-dock-tile.keyboard::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 1;
  border: 2px solid var(--border-focus);
  border-radius: inherit;
  pointer-events: none;
}

.gif-dock-full {
  opacity: 0;
  transition: opacity 0.18s ease-out;
}

.gif-dock-full.shown {
  opacity: 1;
}

.gif-dock.still .gif-dock-full {
  transition: none;
}

.gif-dock-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  -webkit-user-drag: none;
  user-select: none;
}

.gif-dock-slot {
  background: var(--background-senary-alpha);
}

.gif-dock-attribution {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--text-muted);
}

.gif-dock-audio {
  position: absolute;
  z-index: 2;
  bottom: 6px;
  right: 6px;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.gif-dock-audio:hover {
  background: rgba(0, 0, 0, 0.85);
}

@media (prefers-reduced-motion: reduce) {
  .gif-dock-full {
    transition: none;
  }
}
</style>

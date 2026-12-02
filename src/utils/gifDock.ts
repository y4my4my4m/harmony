// Dock-style magnification of the /gif result strip, after the macOS Dock: results grow
// with their own aspect by their distance from the pointer, the row spreads apart around
// it, and every box keeps the strip's bottom edge. Every box is a continuous function of
// the pointer's position: no size or position jumps when the pointer passes from one result
// to the next. Lengths are CSS px in the styleRect space of utils/appZoom.

export interface DockItem {
  /** Left edge in the unmagnified strip. */
  left: number
  width: number
  /** Media width / height. Non-finite or non-positive reads as 1. */
  aspect: number
  /** False for ad slots and the attribution tile: they keep their size and only move. */
  magnify: boolean
}

export interface DockBox {
  left: number
  width: number
  height: number
}

export interface DockOptions {
  /** Height of an unmagnified tile. */
  base: number
  /** Long side of a result at full magnification. */
  maxLong: number
  /** The results area. A strip end inside it stays put; the magnified row is pulled back into it. */
  bounds: { left: number; right: number }
  /** 0 is the strip as laid out, 1 full magnification; values between animate the change. */
  amount?: number
}

export interface DockLayout {
  boxes: DockBox[]
  /** The magnifiable item under the pointer, or the one asked for; -1 when none. */
  focus: number
}

/** Long side a result grows to: about three unmagnified tiles. */
export const DOCK_MAX_LONG_PX = 280
/** Half-width of the full-growth plateau of the magnification profile, tile pitches. */
export const DOCK_PLATEAU = 0.5
/**
 * Raised-cosine falloff of the profile beyond the plateau, tile pitches. A result grows by
 * the profile's mean over its cell: a centre on a result's centre grows it fully and its
 * neighbours by a quarter; one on the boundary between two grows both by three quarters.
 */
export const DOCK_FALLOFF = 0.5
/** The pointer stays at least this far inside the big region when the row is moved. */
const PIN_MARGIN_PX = 12

/** Largest box of `aspect` with long side `long`. */
export function fitLong(aspect: number, long: number): { width: number; height: number } {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1
  return a >= 1 ? { width: long, height: long / a } : { width: long * a, height: long }
}

/** Index of the magnifiable item under `x` (half a gap either side counts), else the nearest one; -1 when none. */
export function dockFocusIndex(items: DockItem[], x: number): number {
  let best = -1
  let bestDistance = Infinity
  items.forEach((item, i) => {
    if (!item.magnify) return
    const next = items[i + 1]
    const prev = items[i - 1]
    const gapRight = next ? Math.max(0, next.left - (item.left + item.width)) : 0
    const gapLeft = prev ? Math.max(0, item.left - (prev.left + prev.width)) : 0
    if (x >= item.left - gapLeft / 2 && x <= item.left + item.width + gapRight / 2) {
      best = i
      bestDistance = -1
      return
    }
    if (bestDistance < 0) return
    const distance = Math.abs(item.left + item.width / 2 - x)
    if (distance < bestDistance) {
      best = i
      bestDistance = distance
    }
  })
  return best
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** Magnification profile `d` tile pitches from the centre, 0-1. */
export function dockGrowth(d: number): number {
  if (d <= DOCK_PLATEAU) return 1
  if (d >= DOCK_PLATEAU + DOCK_FALLOFF) return 0
  return (1 + Math.cos((Math.PI * (d - DOCK_PLATEAU)) / DOCK_FALLOFF)) / 2
}

/** Integral of dockGrowth from 0 to `s` pitches, odd in `s`. */
function growthIntegral(s: number): number {
  const a = Math.abs(s)
  let g: number
  if (a <= DOCK_PLATEAU) g = a
  else if (a >= DOCK_PLATEAU + DOCK_FALLOFF) g = DOCK_PLATEAU + DOCK_FALLOFF / 2
  else {
    const t = a - DOCK_PLATEAU
    g = DOCK_PLATEAU + t / 2 + (DOCK_FALLOFF / (2 * Math.PI)) * Math.sin((Math.PI * t) / DOCK_FALLOFF)
  }
  return Math.sign(s) * g
}

/** Growth of the cell [left, right] around `centre`: the profile's mean over the cell. */
function cellGrowth(left: number, right: number, centre: number, pitch: number): number {
  if (right <= left) return dockGrowth(Math.abs((left + right) / 2 - centre) / pitch)
  return ((growthIntegral((right - centre) / pitch) - growthIntegral((left - centre) / pitch)) * pitch) / (right - left)
}

interface Row {
  sizes: { width: number; height: number }[]
  /** Growth of each item, 0-1; 0 for fixed slots. */
  growth: number[]
  /** Left of each magnified box from the magnified row's start. */
  rel: number[]
}

/** The magnified row around `centre`, each item grown by the profile's mean over its cell. */
function rowAt(items: DockItem[], centre: number, pitch: number, amount: number, options: DockOptions): Row {
  const growth = items.map((it, i) => {
    if (!it.magnify) return 0
    const cellLeft = it.left - gapBefore(items, i) / 2
    const cellRight = it.left + it.width + gapAfter(items, i) / 2
    return amount * cellGrowth(cellLeft, cellRight, centre, pitch)
  })
  const sizes = items.map((it, i) => {
    if (!it.magnify) return { width: it.width, height: options.base }
    const full = fitLong(it.aspect, options.maxLong)
    return { width: lerp(it.width, full.width, growth[i]), height: lerp(options.base, full.height, growth[i]) }
  })
  const rel = new Array<number>(items.length)
  rel[0] = 0
  for (let i = 1; i < items.length; i++) rel[i] = rel[i - 1] + sizes[i - 1].width + gapAfter(items, i - 1)
  return { sizes, growth, rel }
}

const gapAfter = (items: DockItem[], i: number) =>
  i < items.length - 1 ? Math.max(0, items[i + 1].left - (items[i].left + items[i].width)) : 0
const gapBefore = (items: DockItem[], i: number) => (i > 0 ? gapAfter(items, i - 1) : 0)
/** 0 at a neighbour's growth when the pointer is on the anchor's centre, 1 at its growth on their shared boundary. */
const reach = (growth: number) => {
  const t = clamp01((growth - 0.25) / 0.5)
  return t * t * (3 - 2 * t)
}

/**
 * Boxes of the magnified strip, item for item: around `x`, or on the centre of item `focus`
 * (keyboard, long-press). With both, the row is laid out around `x` and `focus` is the focus.
 *
 * The profile is centred on the pointer. The anchor, the item whose cell holds the pointer
 * (dockFocusIndex), keeps the pointer at the same fraction of its magnified cell as of its
 * unmagnified one, a cell being the tile plus half of each gap; the rest follow with their
 * original gaps. Two neighbouring cells meet at the same point on either side of their
 * boundary, so the row does not jump when the anchor changes.
 *
 * A strip end in view stays inside the area, and a magnified result stays inside it: the row
 * moves as far as the pointer stays inside the big region around it, which is the anchor
 * plus a part of each neighbour that grows from none, with the pointer on the anchor's
 * centre, to the whole neighbour, on their shared boundary. The region's edges are
 * continuous in the pointer, so the move is too. The focus is the box under the pointer.
 * At amount 0 every box is the unmagnified one.
 */
export function dockLayout(items: DockItem[], at: { x: number; focus?: number } | { focus: number }, options: DockOptions): DockLayout {
  const unmagnified = { boxes: items.map((it) => ({ left: it.left, width: it.width, height: options.base })), focus: -1 }
  if (!items.length || !items.some((it) => it.magnify)) return unmagnified
  const amount = clamp01(options.amount ?? 1)
  const first = items.findIndex((it) => it.magnify)
  const pitch = Math.max(1, items[first].width + gapAfter(items, first))
  const last = items.length - 1

  let x: number
  let anchor: number
  if ('x' in at) {
    x = at.x
    anchor = dockFocusIndex(items, x)
  } else {
    const f = items[at.focus]
    if (!f) return unmagnified
    anchor = at.focus
    x = f.left + f.width / 2
  }
  if (at.focus !== undefined && !items[at.focus]) return unmagnified

  const row = rowAt(items, x, pitch, amount, options)
  const before = gapBefore(items, anchor) / 2
  const after = gapAfter(items, anchor) / 2
  const cellWidth = items[anchor].width + before + after
  const t = clamp01((x - (items[anchor].left - before)) / cellWidth)
  const anchorLeft = x - t * (row.sizes[anchor].width + before + after) + before
  const lefts = row.rel.map((r) => anchorLeft - row.rel[anchor] + r)
  const right = (i: number) => lefts[i] + row.sizes[i].width

  const prev = anchor > 0 && items[anchor - 1].magnify ? anchor - 1 : -1
  const next = anchor < last && items[anchor + 1].magnify ? anchor + 1 : -1
  const softLeft = lefts[anchor] - (prev >= 0 ? (lefts[anchor] - lefts[prev]) * reach(row.growth[prev]) : 0)
  const softRight = right(anchor) + (next >= 0 ? (right(next) - right(anchor)) * reach(row.growth[next]) : 0)
  // A pointer nearer an area edge than the margin keeps what room it has.
  const marginLeft = Math.min(PIN_MARGIN_PX, Math.max(0, x - options.bounds.left))
  const marginRight = Math.min(PIN_MARGIN_PX, Math.max(0, options.bounds.right - x))
  const roomLeft = Math.max(0, x - softLeft - marginLeft)
  const roomRight = Math.max(0, softRight - x - marginRight)

  const start = items[0].left
  const startVisible = start >= options.bounds.left - 0.5
  const endVisible = items[last].left + items[last].width <= options.bounds.right + 0.5
  // Rightward move a strip start in view, or the region poking out on the left, asks for;
  // leftward on the right. Neither pushes the region out of the area on the other side, so
  // when both ends ask the region stays inside.
  const pushRight = startVisible ? start - lefts[0] : options.bounds.left - softLeft
  const pushLeft = endVisible ? right(last) - options.bounds.right : softRight - options.bounds.right
  const shift =
    Math.min(Math.max(0, pushRight), roomLeft, Math.max(0, options.bounds.right - softRight)) -
    Math.min(Math.max(0, pushLeft), roomRight, Math.max(0, softLeft - options.bounds.left))

  const boxes = items.map((_, i) => ({ left: lefts[i] + shift, width: row.sizes[i].width, height: row.sizes[i].height }))
  let focus = at.focus ?? -1
  if (focus < 0) {
    let best = Infinity
    boxes.forEach((b, i) => {
      if (!items[i].magnify) return
      const distance = x < b.left ? b.left - x : x > b.left + b.width ? x - b.left - b.width : 0
      if (distance < best) {
        best = distance
        focus = i
      }
    })
  }
  return { boxes, focus }
}

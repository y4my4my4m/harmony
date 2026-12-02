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
  /** Box every result fits at full magnification, with its own aspect. */
  full: { width: number; height: number }
  /**
   * Where the magnified row may be seen: the results area, widened on a side where the strip ends
   * in view. The row is drawn clipped to it; the result under the pointer is kept inside it.
   */
  room: { left: number; right: number }
  /** 0 is the strip as laid out, 1 full magnification; values between animate the change. */
  amount?: number
}

export interface DockLayout {
  boxes: DockBox[]
  /** The magnifiable item under the pointer, or the one asked for; -1 when none. */
  focus: number
}

/**
 * Box every result fits at full magnification. One box for all, 16:9: results up to 16:9 wide
 * reach its height, so in the bottom-aligned row the tallest is the one grown most, the one
 * under the pointer. A box per result's long side let a tall neighbour three quarters grown
 * (232px) stand over a wide result at full size (158px).
 */
export const DOCK_FULL_PX = { width: 320, height: 180 }
/** Half-width of the full-growth plateau of the magnification profile, tile pitches. */
export const DOCK_PLATEAU = 0.5
/**
 * Raised-cosine falloff of the profile beyond the plateau, tile pitches. A result grows by
 * the profile's mean over its cell: a centre on a result's centre grows it fully and its
 * neighbours by a quarter; one on the boundary between two grows both by three quarters.
 */
export const DOCK_FALLOFF = 0.5
/** The pointer stays at least this far inside its result when the row is moved. */
const PIN_MARGIN_PX = 12

/** Largest box of `aspect` inside `box`. */
export function fitBox(aspect: number, box: { width: number; height: number }): { width: number; height: number } {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1
  return a >= box.width / box.height ? { width: box.width, height: box.width / a } : { width: box.height * a, height: box.height }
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
    const full = fitBox(it.aspect, options.full)
    return { width: lerp(it.width, full.width, growth[i]), height: lerp(options.base, full.height, growth[i]) }
  })
  const rel = new Array<number>(items.length)
  rel[0] = 0
  for (let i = 1; i < items.length; i++) rel[i] = rel[i - 1] + sizes[i - 1].width + gapBetween(items, i - 1)
  return { sizes, growth, rel }
}

/** Gap between items `i` and `i + 1`; 0 past the strip's ends. */
const gapBetween = (items: DockItem[], i: number) =>
  i >= 0 && i < items.length - 1 ? Math.max(0, items[i + 1].left - (items[i].left + items[i].width)) : 0
/**
 * Gaps either side of item `i`, for its cell. An end item takes its one neighbour's gap on its
 * outer side too: cells of one width give a profile centred on a boundary the same mean on both
 * sides, so the result under the pointer is never grown less than its neighbour.
 */
const gapAfter = (items: DockItem[], i: number) => (i < items.length - 1 ? gapBetween(items, i) : gapBetween(items, i - 1))
const gapBefore = (items: DockItem[], i: number) => (i > 0 ? gapBetween(items, i - 1) : gapBetween(items, i))
/**
 * Boxes of the magnified strip, item for item: around `x`, or on the centre of item `focus`
 * (keyboard, long-press). With both, the row is laid out around `x` and `focus` is the focus.
 *
 * The profile is centred on the pointer, so the result under it is the one grown most. The
 * anchor, the item whose cell holds the pointer (dockFocusIndex), keeps the pointer at the
 * same fraction of its magnified cell as of its unmagnified one, a cell being the tile plus
 * half of each gap; the rest follow with their original gaps. Two neighbouring cells meet at
 * the same point on either side of their boundary, so the row does not jump when the anchor
 * changes. The row spreads both ways from the pointer and moves under it only to keep the
 * anchor inside `room`, and no further than keeps the pointer on the anchor. A held focus is
 * kept inside `room` whole. At amount 0 every box is the unmagnified one.
 */
export function dockLayout(items: DockItem[], at: { x: number; focus?: number } | { focus: number }, options: DockOptions): DockLayout {
  const unmagnified = { boxes: items.map((it) => ({ left: it.left, width: it.width, height: options.base })), focus: -1 }
  if (!items.length || !items.some((it) => it.magnify)) return unmagnified
  const amount = clamp01(options.amount ?? 1)
  const first = items.findIndex((it) => it.magnify)
  const pitch = Math.max(1, items[first].width + gapAfter(items, first))

  let x: number
  let anchor: number
  const pointer = 'x' in at
  if (pointer) {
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

  // Into `room`: a held focus whole; under a pointer, as far as the pointer stays on the anchor.
  const kept = 'focus' in at && at.focus !== undefined ? at.focus : anchor
  const keptLeft = lefts[kept]
  const keptRight = keptLeft + row.sizes[kept].width
  let shift = Math.max(0, options.room.left - keptLeft) - Math.max(0, keptRight - options.room.right)
  if (pointer && kept === anchor) {
    // A move only as far as the pointer stays on the anchor, and never out of `room` on the other side.
    // A pointer nearer the room's edge than the margin keeps what room it has.
    const marginLeft = Math.min(PIN_MARGIN_PX, Math.max(0, x - options.room.left))
    const marginRight = Math.min(PIN_MARGIN_PX, Math.max(0, options.room.right - x))
    if (shift > 0) shift = Math.min(shift, Math.max(0, x - keptLeft - marginLeft), Math.max(0, options.room.right - keptRight))
    else if (shift < 0) shift = Math.max(shift, -Math.max(0, keptRight - x - marginRight), -Math.max(0, keptLeft - options.room.left))
  }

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

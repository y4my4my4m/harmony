import { describe, expect, it } from 'vitest'
import { dockFocusIndex, dockGrowth, dockLayout, fitBox, type DockBox, type DockItem } from '../gifDock'

// The /gif strip: 88px tiles 4px apart from x = 0, inside a 648px results area.
const strip = (n: number, aspect = 16 / 9): DockItem[] =>
  Array.from({ length: n }, (_, i) => ({ left: i * 92, width: 88, aspect, magnify: true }))
const options = { base: 88, full: { width: 320, height: 180 }, room: { left: 0, right: 648 } }
// Room past every strip below: nothing clamps the row.
const open = { ...options, room: { left: -5000, right: 5000 } }
// Width and height a 16:9 result adds at full size.
const GROW_W = 320 - 88
const GROW_H = 180 - 88
const centre = (i: number) => i * 92 + 44

describe('fitBox', () => {
  it('fits the aspect inside the box: up to 16:9 by its height, wider by its width', () => {
    const box = { width: 320, height: 180 }
    expect(fitBox(16 / 9, box)).toEqual({ width: 320, height: 180 })
    expect(fitBox(3 / 4, box)).toEqual({ width: 135, height: 180 })
    expect(fitBox(1, box)).toEqual({ width: 180, height: 180 })
    expect(fitBox(2, box)).toEqual({ width: 320, height: 160 })
    expect(fitBox(NaN, { width: 100, height: 100 })).toEqual({ width: 100, height: 100 })
  })
})

describe('dockFocusIndex', () => {
  const items = strip(5)

  it('picks the tile under x, half a gap either side included', () => {
    expect(dockFocusIndex(items, centre(2))).toBe(2)
    expect(dockFocusIndex(items, 2 * 92 + 89)).toBe(2)
    expect(dockFocusIndex(items, 2 * 92 + 91)).toBe(3)
  })

  it('takes the nearest tile beyond the ends and skips fixed slots', () => {
    expect(dockFocusIndex(items, -50)).toBe(0)
    expect(dockFocusIndex(items, 1000)).toBe(4)
    const withAd = [...strip(2), { left: 184, width: 200, aspect: 1, magnify: false }]
    expect(dockFocusIndex(withAd, 250)).toBe(1)
  })
})

describe('dockGrowth', () => {
  it('is full on the plateau, half way down the falloff at its middle, none past it, continuous', () => {
    expect(dockGrowth(0)).toBe(1)
    expect(dockGrowth(0.5)).toBe(1)
    expect(dockGrowth(0.75)).toBeCloseTo(0.5, 6)
    expect(dockGrowth(1)).toBe(0)
    // Steepest at the falloff's middle: pi / (2 * 0.5) per pitch.
    for (let d = 0; d < 1.5; d += 0.01) expect(Math.abs(dockGrowth(d + 0.01) - dockGrowth(d))).toBeLessThan(0.0315)
  })
})

/** The box under x, its gaps shared with its neighbours; -1 when none. */
const under = (boxes: DockBox[], x: number) => boxes.findIndex((b) => x >= b.left - 2.01 && x <= b.left + b.width + 2.01)

// Unscrolled long strip (start in view), short strip (both ends), strip scrolled to its end, and to its middle.
const shifted = (items: DockItem[], by: number) => items.map((it) => ({ ...it, left: it.left + by }))
const cases: [string, DockItem[]][] = [
  ['start in view', strip(16)],
  ['both ends in view', strip(7)],
  ['end in view', shifted(strip(16), -824)],
  ['scrolled to the middle', shifted(strip(24), -700)],
]

describe('dockLayout', () => {
  it('is the strip as laid out at amount 0', () => {
    const items = strip(7)
    for (const at of [{ x: centre(3) + 20 }, { focus: 3 }]) {
      const { boxes } = dockLayout(items, at, { ...options, amount: 0 })
      boxes.forEach((b, i) => {
        expect(b.left).toBeCloseTo(items[i].left, 6)
        expect(b.width).toBe(88)
        expect(b.height).toBe(88)
      })
    }
  })

  it.each(cases)('grows the result pointed at on its centre to full size, under the pointer (%s)', (_, items) => {
    items.forEach((it, i) => {
      const x = it.left + it.width / 2
      if (x < 14 || x > 634) return
      const { boxes, focus } = dockLayout(items, { x }, options)
      expect(focus).toBe(i)
      expect(boxes[i].width).toBeCloseTo(320, 3)
      expect(boxes[i].height).toBeCloseTo(180, 3)
      expect(x).toBeGreaterThanOrEqual(boxes[i].left + 11.5)
      expect(x).toBeLessThanOrEqual(boxes[i].left + boxes[i].width - 11.5)
    })
  })

  // Wide, tall, square and 4:3 results side by side.
  const mixed = (n: number) => strip(n).map((it, i) => ({ ...it, aspect: [16 / 9, 3 / 4, 1, 4 / 3][i % 4] }))
  it.each([
    ['start in view', mixed(16)],
    ['both ends in view', mixed(7)],
    ['end in view', shifted(mixed(16), -824)],
    ['scrolled to the middle', shifted(mixed(24), -700)],
  ] as [string, DockItem[]][])('draws the result under the pointer as the tallest, whatever their shapes (%s)', (_, items) => {
    for (const room of [options, open]) {
      for (let x = 14; x <= 634; x += 1) {
        const { boxes, focus } = dockLayout(items, { x }, room)
        expect(under(boxes, x)).toBe(focus)
        expect(boxes[focus].height).toBeGreaterThanOrEqual(Math.max(...boxes.map((b) => b.height)) - 0.01)
      }
    }
  })

  // Spread both ways from the pointer, nothing clamped: continuous everywhere, the change of
  // result under the pointer included. Measured at most 3.3px of size or position per px.
  it.each(cases)('moves no box by more than a few px for a 1px pointer move (%s)', (_, items) => {
    for (const step of [1, 0.1]) {
      let previous: DockBox[] | null = null
      for (let x = 0; x <= 648; x += step) {
        const { boxes } = dockLayout(items, { x }, open)
        if (previous) {
          boxes.forEach((b, i) => {
            expect(Math.abs(b.width - previous![i].width)).toBeLessThan(4 * step)
            expect(Math.abs(b.height - previous![i].height)).toBeLessThan(4 * step)
            expect(Math.abs(b.left - previous![i].left)).toBeLessThan(4 * step)
          })
        }
        previous = boxes
      }
    }
  })

  it('grows neighbours by distance and leaves far tiles alone', () => {
    const { boxes } = dockLayout(strip(9), { focus: 4 }, options)
    expect(boxes[4].width).toBe(320)
    expect(boxes[3].width).toBeCloseTo(88 + 0.25 * GROW_W, 6)
    expect(boxes[5].width).toBeCloseTo(boxes[3].width, 6)
    expect(boxes[2].width).toBe(88)
    expect(boxes[6].height).toBe(88)
  })

  it('spreads the row with the original gaps, no overlaps', () => {
    for (const at of [{ x: 300 }, { focus: 4 }]) {
      const { boxes } = dockLayout(strip(9), at, options)
      for (let i = 1; i < boxes.length; i++) {
        expect(boxes[i].left).toBeCloseTo(boxes[i - 1].left + boxes[i - 1].width + 4, 6)
      }
    }
  })

  it('keeps the pointer at the same fraction of its result\'s cell, the row spreading both ways', () => {
    const x = 5 * 92 + 22
    const { boxes } = dockLayout(strip(16), { x }, open)
    // Unmagnified cell 458-550: the pointer is 24/92 into it.
    expect(boxes[5].left - 2).toBeCloseTo(x - (24 / 92) * (boxes[5].width + 4), 6)
    expect(boxes[0].left).toBeLessThan(0)
  })

  it('moves the row only to keep the result under the pointer inside the room, the pointer still on it', () => {
    for (const x of [4, 20, centre(0), 80]) {
      const { boxes, focus } = dockLayout(strip(16), { x }, options)
      expect(focus).toBe(0)
      expect(boxes[0].left).toBeGreaterThanOrEqual(-0.01)
      expect(x).toBeGreaterThanOrEqual(boxes[0].left + Math.min(12, x) - 0.01)
    }
    const end = shifted(strip(16), -824)
    const x = end[15].left + 44
    const { boxes } = dockLayout(end, { x }, options)
    expect(boxes[15].left + boxes[15].width).toBeLessThanOrEqual(648.01)
    expect(boxes[15].width).toBeCloseTo(320, 3)
  })

  it('keeps a held focus inside the room whole', () => {
    const { boxes } = dockLayout(strip(16), { focus: 0 }, options)
    expect(boxes[0].left).toBeGreaterThanOrEqual(-0.01)
    expect(boxes[0].width).toBe(320)
    const end = dockLayout(shifted(strip(16), -824), { focus: 15 }, options)
    expect(end.boxes[15].left + end.boxes[15].width).toBeLessThanOrEqual(648.01)
  })

  it('moves fixed slots without resizing them', () => {
    const items: DockItem[] = [...strip(3), { left: 276, width: 200, aspect: 1, magnify: false }]
    const { boxes } = dockLayout(items, { focus: 2 }, options)
    expect(boxes[3].width).toBe(200)
    expect(boxes[3].height).toBe(88)
    expect(boxes[3].left).toBeCloseTo(boxes[2].left + boxes[2].width + 4, 6)
  })

  it('never takes a fixed slot as the focus', () => {
    const items: DockItem[] = [...strip(3), { left: 276, width: 200, aspect: 1, magnify: false }]
    for (let x = 0; x <= 648; x += 8) {
      const { focus } = dockLayout(items, { x }, options)
      expect(items[focus].magnify).toBe(true)
    }
  })

  it('sizes a tall result by the box height', () => {
    const { boxes } = dockLayout(strip(5, 3 / 4), { focus: 2 }, options)
    expect(boxes[2].width).toBe(135)
    expect(boxes[2].height).toBe(180)
  })
})

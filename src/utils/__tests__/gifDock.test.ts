import { describe, expect, it } from 'vitest'
import { dockFocusIndex, dockGrowth, dockLayout, fitLong, type DockBox, type DockItem } from '../gifDock'

// The /gif strip: 88px tiles 4px apart from x = 0, inside a 648px results area.
const strip = (n: number, aspect = 16 / 9): DockItem[] =>
  Array.from({ length: n }, (_, i) => ({ left: i * 92, width: 88, aspect, magnify: true }))
const options = { base: 88, maxLong: 280, bounds: { left: 0, right: 648 } }
const centre = (i: number) => i * 92 + 44

describe('fitLong', () => {
  it('puts the long side at the given length, aspect kept', () => {
    expect(fitLong(16 / 9, 280)).toEqual({ width: 280, height: 157.5 })
    expect(fitLong(3 / 4, 280)).toEqual({ width: 210, height: 280 })
    expect(fitLong(NaN, 100)).toEqual({ width: 100, height: 100 })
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
      expect(boxes[i].width).toBeCloseTo(280, 3)
      expect(boxes[i].height).toBeCloseTo(157.5, 3)
      expect(x).toBeGreaterThanOrEqual(boxes[i].left + 11.5)
      expect(x).toBeLessThanOrEqual(boxes[i].left + boxes[i].width - 11.5)
    })
  })

  it.each(cases)('keeps a box at least a third grown under the pointer anywhere (%s)', (_, items) => {
    for (let x = 14; x <= 634; x += 3) {
      const { boxes, focus } = dockLayout(items, { x }, options)
      expect(under(boxes, x)).toBe(focus)
      expect(boxes[focus].width).toBeGreaterThanOrEqual(88 + 192 / 3)
      expect(boxes[focus].height).toBeCloseTo(88 + ((boxes[focus].width - 88) / 192) * (157.5 - 88), 6)
    }
  })

  // Measured slope at most 10.5px of size or position per px of pointer (both ends in view;
  // 7.5 otherwise), the same at 0.1px steps: continuous everywhere, the change of result under
  // the pointer included.
  it.each(cases)('moves no box by more than a few px for a 1px pointer move (%s)', (_, items) => {
    for (const step of [1, 0.1]) {
      let previous: DockBox[] | null = null
      for (let x = 0; x <= 648; x += step) {
        const { boxes } = dockLayout(items, { x }, options)
        if (previous) {
          boxes.forEach((b, i) => {
            expect(Math.abs(b.width - previous![i].width)).toBeLessThan(11 * step)
            expect(Math.abs(b.height - previous![i].height)).toBeLessThan(11 * step)
            expect(Math.abs(b.left - previous![i].left)).toBeLessThan(11 * step)
          })
        }
        previous = boxes
      }
    }
  })

  it('grows neighbours by distance and leaves far tiles alone', () => {
    const { boxes } = dockLayout(strip(9), { focus: 4 }, options)
    expect(boxes[4].width).toBe(280)
    expect(boxes[3].width).toBeCloseTo(88 + 0.25 * 192, 6)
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

  it('keeps a strip start that is in view in place under a pointer on its first result', () => {
    for (let x = 0; x <= 80; x += 4) expect(dockLayout(strip(16), { x }, options).boxes[0].left).toBeCloseTo(0, 6)
  })

  it('pulls the row back towards a strip start in view, the pointer still on its result', () => {
    const x = centre(1)
    const { boxes } = dockLayout(strip(16), { x }, options)
    expect(boxes[0].left).toBeGreaterThan(-20)
    expect(boxes[1].left).toBeCloseTo(x - 12, 0)
  })

  it('pulls a short strip that fits back towards its start, the pointer still on its result', () => {
    const x = centre(1)
    const { boxes } = dockLayout(strip(3), { x }, options)
    // Anchored at the pointer alone the first tile would start at x - 140 - 4 - its width (-144).
    expect(boxes[0].left).toBeGreaterThan(-20)
    expect(boxes[1].left).toBeCloseTo(x - 12, 0)
  })

  it('keeps the results of a strip end in view inside the area', () => {
    for (const items of [strip(7), shifted(strip(16), -824)]) {
      const lastIndex = items.length - 1
      const x = items[lastIndex].left + items[lastIndex].width / 2
      const { boxes, focus } = dockLayout(items, { x }, options)
      expect(focus).toBe(lastIndex)
      expect(boxes[lastIndex].left + boxes[lastIndex].width).toBeLessThanOrEqual(648 + 0.01)
      expect(boxes[lastIndex].width).toBeCloseTo(280, 3)
    }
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

  it('sizes a tall result by its height', () => {
    const { boxes } = dockLayout(strip(5, 3 / 4), { focus: 2 }, options)
    expect(boxes[2].width).toBe(210)
    expect(boxes[2].height).toBe(280)
  })
})

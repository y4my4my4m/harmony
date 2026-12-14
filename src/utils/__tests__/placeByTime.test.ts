import { describe, expect, it } from 'vitest'
import { placeByTime } from '../placeByTime'

// Messages and lines as minutes; a line becomes 'L<minute>'.
const place = (items: number[], lines: number[], reachesPresent = true, reachesStart = true) =>
  placeByTime<string, number>(items.map(String), lines, Number, (l) => l, (l) => `L${l}`, reachesPresent, reachesStart)

describe('placeByTime', () => {
  it('puts each line before the first item newer than it', () => {
    expect(place([0, 10, 20], [5, 15])).toEqual(['0', 'L5', '10', 'L15', '20'])
  })

  it('keeps a line as old as an item after it', () => {
    expect(place([0, 10], [10])).toEqual(['0', '10', 'L10'])
  })

  it('ends a list that reaches the present with the newer lines, and leaves them out of one that does not', () => {
    expect(place([0, 10], [30])).toEqual(['0', '10', 'L30'])
    expect(place([0, 10], [5, 30], false)).toEqual(['0', 'L5', '10'])
  })

  it('leads a list that reaches the start with the older lines, and leaves them out of one that does not', () => {
    expect(place([10, 20], [5, 15])).toEqual(['L5', '10', 'L15', '20'])
    expect(place([10, 20], [5, 15], true, false)).toEqual(['10', 'L15', '20'])
    expect(place([10, 20], [5, 10, 30], false, false)).toEqual(['10', 'L10', '20'])
  })

  it('places lines in an empty list by the present alone', () => {
    expect(place([], [3], true, false)).toEqual(['L3'])
    expect(place([], [3], false, true)).toEqual([])
  })

  it('returns the items alone without lines, and the lines alone without items', () => {
    expect(place([0, 10], [])).toEqual(['0', '10'])
    expect(place([], [3, 4])).toEqual(['L3', 'L4'])
  })
})

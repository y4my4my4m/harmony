/**
 * `items` with `lines` among them, both in time order: each line goes before the first item
 * newer than it; a line as old as an item follows it. Lines older than every item lead the list
 * only when `reachesStart`, and lines newer than every item follow the last one only when
 * `reachesPresent`: a list that starts or ends in the past has no place for them. Without items,
 * `reachesPresent` alone decides.
 */
export function placeByTime<I, L>(
  items: readonly I[],
  lines: readonly L[],
  itemTime: (item: I) => number,
  lineTime: (line: L) => number,
  toItem: (line: L) => I,
  reachesPresent: boolean,
  reachesStart = true,
): I[] {
  if (lines.length === 0) return [...items]
  const out: I[] = []
  let next = 0
  if (items.length > 0 && !reachesStart) {
    const first = itemTime(items[0])
    while (next < lines.length && lineTime(lines[next]) < first) next++
  }
  for (const item of items) {
    const time = itemTime(item)
    while (next < lines.length && lineTime(lines[next]) < time) out.push(toItem(lines[next++]))
    out.push(item)
  }
  if (reachesPresent) while (next < lines.length) out.push(toItem(lines[next++]))
  return out
}

import type { Analysis, Pos, Region } from '../types.ts'

export const isBefore = (a: Pos, b: Pos): boolean => a.line < b.line || (a.line === b.line && a.col < b.col)

/**
 * Finds the deepest region containing a position. Regions are in pre-order, so after finding the last
 * one that starts before the position, only it and the regions around it can contain it.
 */
export function innermost(regions: readonly Region[]): (pos: Pos) => Region | null {
  // Sorted by start; regions that start together keep their order, outer first.
  const sorted = [...regions].sort((a, b) => a.start.line - b.start.line || a.start.col - b.start.col || a.id - b.id)
  // `outer[i]`: index of the closest earlier entry that contains entry i.
  const outer: number[] = []
  const open: number[] = []
  sorted.forEach((r, i) => {
    while (open.length && !isBefore(r.start, sorted[open.at(-1)!]!.end)) open.pop()
    outer.push(open.at(-1) ?? -1)
    open.push(i)
  })
  return (pos) => {
    let low = 0
    let high = sorted.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (isBefore(pos, sorted[middle]!.start)) high = middle
      else low = middle + 1
    }
    for (let i = low - 1; i >= 0; i = outer[i]!) if (isBefore(pos, sorted[i]!.end)) return sorted[i]!
    return null
  }
}

/** Line ranges the runtimes must watch to judge the given changed lines. */
export function watchRanges(analysis: Analysis, changed: Iterable<number>): [number, number][] {
  const ids = new Set<number>()
  for (const line of changed) for (const id of analysis.lines[line - 1] ?? []) ids.add(id)
  // Whether a statement finished is shown by the one after it.
  for (const id of [...ids]) for (let r: Region | undefined = analysis.regions[id]; r; r = r.parent === null ? undefined : analysis.regions[r.parent]) if (r.next !== undefined) ids.add(r.next)
  const ranges = [...ids].map((id) => {
    const r = analysis.regions[id]!
    return [r.start.line, r.end.line] as [number, number]
  }).sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1])
    else merged.push(range)
  }
  return merged
}

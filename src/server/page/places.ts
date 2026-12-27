/** Places in the diff that still need a look, and the way from one to the next. */
import type { Report, Row } from '../../engine/report.ts'

export interface Place { readonly file: string; readonly line: number; readonly end: number }
export const isLeft = (row: Row): boolean => row.s === 'never' || row.s === 'partial' || row.s === 'unsure'

/** Lines of the same kind that stand together are one place. Braces between them do not split it. */
export function placesIn(report: Report, order: readonly string[]): Place[] {
  const files = new Map(report.files.map((f) => [f.path, f]))
  return order.flatMap((path) => (files.get(path)?.hunks ?? []).flatMap((hunk) => {
    const found: { file: string; line: number; end: number; kind: string }[] = []
    let isOpen = false
    for (const row of hunk.rows) {
      if (row.k === 'del') continue
      if (isLeft(row)) {
        const last = found.at(-1)
        if (isOpen && last && last.kind === row.s) last.end = row.n!
        else found.push({ file: path, line: row.n!, end: row.n!, kind: row.s! })
        isOpen = true
      } else if (row.k !== 'add' || row.s) isOpen = false
    }
    return found
  }))
}

/** The place after or before the current one, also when that one was lit in the meantime. */
export function step(places: readonly Place[], order: readonly string[], now: Place | null, by: 1 | -1): Place | null {
  if (!places.length) return null
  if (!now) return by > 0 ? places[0]! : places.at(-1)!
  const at = (p: Place): readonly [number, number] => [order.indexOf(p.file), p.line]
  const [file, line] = at(now)
  const isAfter = (p: Place) => { const [f, l] = at(p); return f > file || (f === file && l > line) }
  const isBefore = (p: Place) => { const [f, l] = at(p); return f < file || (f === file && l < line) }
  return by > 0 ? places.find(isAfter) ?? places[0]! : places.findLast(isBefore) ?? places.at(-1)!
}

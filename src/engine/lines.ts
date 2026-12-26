import { diffArrays, structuredPatch } from 'diff'
import { normalizeText, splitLines } from '../text.ts'

export interface DiffLine { readonly kind: 'context' | 'add' | 'del'; readonly oldLine: number | null; readonly newLine: number | null; readonly text: string }
export interface Hunk { readonly header: string; readonly lines: readonly DiffLine[] }

export function diffHunks(base: string, current: string, context = 3): Hunk[] {
  const patch = structuredPatch('a', 'b', normalizeText(base), normalizeText(current), '', '', { context })
  return (patch?.hunks ?? []).map((h) => {
    let oldLine = h.oldLines === 0 ? h.oldStart + 1 : h.oldStart
    let newLine = h.newStart
    const lines = h.lines.filter((l) => !l.startsWith('\\')).map((raw): DiffLine => {
      const text = raw.slice(1)
      if (raw[0] === '+') return { kind: 'add', oldLine: null, newLine: newLine++, text }
      if (raw[0] === '-') return { kind: 'del', oldLine: oldLine++, newLine: null, text }
      return { kind: 'context', oldLine: oldLine++, newLine: newLine++, text }
    })
    return { header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, lines }
  })
}

export const changedLines = (hunks: readonly Hunk[]): number[] =>
  hunks.flatMap((h) => h.lines.filter((l) => l.kind === 'add').map((l) => l.newLine!))

/** Maps line numbers of `from` to the matching unchanged lines of `to`. */
export function alignLines(from: string, to: string): Map<number, number> {
  const map = new Map<number, number>()
  let a = 1
  let b = 1
  for (const part of diffArrays(splitLines(from), splitLines(to))) {
    const n = part.value.length
    if (part.added) b += n
    else if (part.removed) a += n
    else for (let i = 0; i < n; i++) map.set(a++, b++)
  }
  return map
}
